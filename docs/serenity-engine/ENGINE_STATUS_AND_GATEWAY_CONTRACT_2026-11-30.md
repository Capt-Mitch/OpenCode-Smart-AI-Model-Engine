# Smart Model Orchestrator — Engine Status and Gateway Contract

**Date:** 2026-11-30
**Worktree:** `<SERENITY_WORKTREE>`
**Branch:** `smo/serenity-coordinator-20261130`
**Status:** Coordinator, fake-upstream gateway, and staging mTLS service implemented and locally tested (51 tests); production readiness false. No service installed or started.

## 1. Verified implementation

Current staged files:
- `jarvis/smo/coordinator.py` — single-slot admission authority
- `jarvis/smo/gateway.py` — durable-permit Strata chat-completion gateway
- `jarvis/smo/service.py` — Windows mTLS service/API, not installed or started
- `tests/smo/test_coordinator.py`
- `tests/smo/test_gateway.py`
- `tests/smo/test_service.py`
- `(independent review request intentionally excluded from this distribution snapshot)`

The coordinator is a local-SQLite, cross-process admission authority for the fixed resource `strata.local.child-agent`, capacity one.

Implemented:
- SQLite WAL, `synchronous=FULL`, foreign-key enforcement, busy timeout, serialized `BEGIN IMMEDIATE` transactions.
- Monotonic database-backed fencing counter.
- Strict FIFO queue sequence, owner-bound cancellation and idempotent admission keys.
- HMAC-derived lease capability; only capability hash stored.
- Owner + fence + capability validation, renewal with capability rotation, safe release.
- Lease TTL expiry quarantines the slot; TTL alone never frees capacity or promotes a waiter.
- Clock rollback persists a degraded state until explicit admin reconciliation.
- Admin recovery requires strong admin credential, non-empty reason and explicit operator liveness attestation.
- Schema v2 additive migration adds durable `inflight_requests`.
- `begin_inference` commits a single-flight permit before the gateway forwards any request.
- `end_inference` removes the permit only when the gateway has conclusively consumed the complete upstream response.
- Release and another inference are blocked while an in-flight permit exists.
- Crash-left permits survive restart and require explicit admin recovery; they are not auto-cleared.
- Status is not ready if required HMAC/admin credentials are absent.
- Audit JSON remains valid when bounded metadata overflows; identifiers reject control characters.
- Removed capability derivation helper because session ID + fence alone must not be enough to retrieve capability material.

Latest verified command:
```powershell
<PYTHON_ENV>\python.exe -m py_compile <SERENITY_WORKTREE>\jarvis\smo\coordinator.py
<PYTHON_ENV>\python.exe -m pytest -q <SERENITY_WORKTREE>\tests\smo
```
Latest verified command (2026-11-30):
```powershell
<PYTHON_ENV>\python.exe -m py_compile <SERENITY_WORKTREE>\jarvis\smo\coordinator.py <SERENITY_WORKTREE>\jarvis\smo\gateway.py <SERENITY_WORKTREE>\jarvis\smo\service.py
<PYTHON_ENV>\python.exe -m pytest -o addopts= -q <SERENITY_WORKTREE>\tests\smo
```
Result: **51 passed in 7.24s, exit code 0**. Pytest emitted an existing `pytest-asyncio` fixture-loop-scope deprecation warning. Tests are local coordinator tests, fake-upstream HTTP tests, and generated-certificate unit tests. They do not prove live TLS, Credential Manager, Tailscale, Strata, OpenCode plugin runtime, or OS bypass enforcement. No lint/type checker (ruff, mypy, pyright) was installed in the coordinator host venv.

## 2. Runtime facts observed read-only

- coordinator host Strata OpenAI-compatible model endpoint: `127.0.0.1:8081`.
- coordinator host `GET /v1/models` returned `qwen3.8-flash-next-q2_0` as loaded.
- OpenCode host's local SSH loopback forward: `127.0.0.1:18081`; `GET /v1/models` through it succeeded.
- The coordinator host address is intentionally omitted from this public repository; never hardcode deployment addresses.\r\n- Strata listener is loopback-only on coordinator host. This prevents remote hosts from directly reaching it, but **does not prevent another local process on coordinator host from bypassing a local gateway**.
- No service, firewall, Strata, active OpenCode config, provider, credential, or startup changes were made.
- Service startup now refuses to proceed unless an explicit direct-Strata-bypass-blocked readiness signal is true. That signal is deliberately hardcoded false today; no deployment can start until an independently verified OS/network enforcement implementation replaces it.
- mTLS TLS context currently does not enable CRL checking. Treat revocation as a release blocker, not a completed control.

## 3. Mandatory service/gateway contract

### 3.1 Service identity and transport
- Separate HTTPS/mTLS service for OpenCode host client and owner/admin.
- Staging implementation requires TLS 1.2+, configured server certificate/key, trusted client CA, verified client certificates, clientAuth EKU + digitalSignature key usage, and one exact URI SAN matched to disjoint client/admin principal allowlists.
- **Not yet implemented:** certificate revocation/CRL checking, server certificate identity validation by the OpenCode host client, certificate rotation/revocation runbook, and end-to-end TLS tests.
- Do not assume an ASGI app receives peer certificates. ASGI defines a TLS extension that may carry `client_cert_chain`, but it is an optional server extension; verify the selected server actually supplies it before using it for identity. See [ASGI TLS extension](https://asgi.readthedocs.io/en/latest/specs/tls.html).
- Preferred simple transport is Python stdlib `ssl` + `http.server.ThreadingHTTPServer`, where the handler can obtain the verified peer certificate from the TLS socket. If a reverse proxy is used, it must strip inbound client-cert identity headers and inject its own verified identity; backend must bind loopback-only.
- Bind only to a configured Tailscale CGNAT address in `100.64.0.0/10`; reject wildcard, LAN, public and loopback addresses for the remote listener. No guessed/default address.
- No bearer-token fallback. No static secret in source/config/environment/command line/logs.
- Read HMAC and admin recovery values from Windows Credential Manager under the dedicated service account. Missing credentials => no admission and readiness false.
- Namespace caller session IDs with the authenticated mTLS principal. Never use a client-supplied session string as the entire identity.
- Model allowlist is explicit and exact. Empty/missing allowlist => no admission.

### 3.2 API
- `GET /health` and `GET /v1/smo/status`
- `POST /v1/smo/admit`
- `POST /v1/smo/renew`
- `POST /v1/smo/release`
- `POST /v1/smo/cancel`
- `POST /v1/smo/recover` (admin certificate + admin credential + reason + explicit operator liveness attestation)
- Do not expose internal/test clock overrides over HTTP.
- Do not return secrets or raw database details in health/status.

### 3.3 Inference gateway
- Allow only `POST /v1/chat/completions` until additional Strata routes are independently verified.
- Fixed upstream: `http://127.0.0.1:8081/v1/chat/completions`; no caller-supplied URL/path.
- Require lease ID, session ID, fencing token and capability headers.
- Enforce body size, JSON schema, model field and exact equality with the model bound to the lease.
- Call `begin_inference` and commit its durable permit **before** sending any bytes to Strata.
- Consume the complete upstream response before calling `end_inference`.
- Never retry an ambiguous request. On timeout, partial response, gateway crash or uncertain upstream execution, retain the permit. Recovery requires an operator to verify the Strata request/child stopped.
- On downstream disconnect, drain upstream to completion if possible. If completion cannot be proven, retain permit.
- Allowlist forwarded request/response headers. Never log prompt/body, capability, admin credential or auth material.
- A request that is fully consumed upstream can safely end its permit even if the downstream client disconnected after that; if upstream completion is ambiguous, do not clear it.

## 4. Direct-Strata bypass is still an explicit release blocker

A gateway alone does not enforce exclusive access while coordinator host Strata remains reachable by arbitrary local processes. Current loopback binding limits remote reachability but is not process-level access control.

Before production activation, the owner must select and verify an OS/network enforcement design that:
1. permits inference traffic only from the gateway execution identity/path;
2. denies all other local and remote callers direct access to Strata;
3. does not weaken JARVIS or Strata authentication;
4. is tested from OpenCode host, coordinator host local processes, other local accounts, and a second machine;
5. is reversible and has a tested rollback.

Do not claim the gateway is the only Strata path until those tests pass. Do not change firewall or Strata as part of staging work.

## 5. Recovery semantics

- Lease TTL expiry is not proof that the child stopped.
- A persisted in-flight permit after gateway/service restart is treated as unknown execution state.
- The coordinator must remain occupied until the gateway confirms full response consumption or the owner performs an audited break-glass recovery.
- The recovery flag is an **operator attestation**, not cryptographic proof of process termination. The runbook must require checking the exact Strata request/child/process and confirming it is stopped before recovery.
- Never auto-clear in-flight rows on startup, based on TTL, or because the client socket closed.

## 6. Readiness gates

Production readiness remains false until all are independently proven:
- [ ] service and gateway implemented and reviewed
- [ ] TLS/mTLS peer identity validated end-to-end
- [ ] Windows Credential Manager secret retrieval tested under the actual service identity
- [ ] explicit allowed-model config reviewed
- [ ] coordinator and gateway adversarial tests pass
- [ ] gateway timeout/disconnect/crash tests prove durable permit retention
- [ ] direct-Strata bypass denied by verified OS/network policy
- [ ] OpenCode plugin integration tested against supported Desktop runtime
- [ ] plugin remains disabled by default and no active config is changed without owner approval
- [ ] independent security review and owner approval

## 7. OpenCode runtime compatibility note

OpenCode host has two OpenCode CLIs:
- PATH CLI: v2.2.0. Its `opencode models` command returned no model catalogue.
- Desktop-bundled CLI: v2.4.2. Its `models` command listed `strata/qwen3.8-flash-next-q2_0`.

Use the Desktop-bundled v2.4.2 CLI for any further SMO work. Attempts to run the coding task through the CLI/desktop service did not produce a usable task result; no new SMO files were written by those attempts. The user's active Desktop service was left running. Do not assume CLI transport success from a process-start acknowledgement.

## 8. Non-negotiable staging boundaries

No service installation, startup registration, live firewall/Strata changes, credentials provisioning/read, provider inference, active OpenCode config changes, plugin activation, commit, push or deployment occurred. Keep all further work in this worktree until full review and explicit owner approval.

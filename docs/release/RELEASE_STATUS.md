# Release status — 2026-12-01

**Release decision: NO-GO for production deployment or activation.**

This repository is a distribution snapshot of the current engineering implementation. It is intended for review, reproducible development, and future release hardening.

## Evidence-backed status

| Area | Evidence | Decision |
|---|---|---|
| Plugin Node unit/lifecycle tests | 123 passing | Pass for tested scope |
| Plugin strict TypeScript/build | Strict typecheck and production bundle pass | Pass |
| Model-request routing | Per-session route registry, capability rotation and model.request hook registration tests pass | Partial; actual host invocation still unproven |
| Windows certificate-store relay | Local Dragon1 mTLS mock integration passed; non-exportable CurrentUser\\My key used; fixed routes, controls and SSE verified | Pass for local mock scope only |
| Serenity coordinator/gateway/service | 55 tests passing, including 4 live local mTLS service tests | Pass for tested local/fake-upstream scope |
| End-to-end plugin-to-real-Serenity fencing | Not proven | Blocker |
| Production certificate trust/revocation/rotation and enrollment | Chain/pin logic implemented; real CA trust, revocation, rotation and enrollment not proven | Blocker |
| Direct-Strata bypass prevention | Not implemented/verified | Critical blocker |
| Provider entitlement/quota/no-overage | Not verified | Blocker |
| Comparative model benchmarks | Not completed | Blocker |
| Independent security review and rollback | Not completed | Blocker |

## Non-negotiable invariants

- Plugin remains disabled by default.
- Unknown host versions fail closed.
- Unknown provider billing/quota/privacy/health means ineligible.
- Metered billing is prohibited unless separately authorized by the owner.
- A possibly running inference retains its durable permit.
- Lease expiry alone never authorizes a second inference.
- Stale fencing tokens are rejected by the authoritative gateway.
- No direct Strata bypass may remain if global single-flight is claimed.
- No production changes without final explicit owner approval.

## Snapshot caveat

The Serenity engine distribution was re-tested on Dragon1 with Python 3.12 and pytest: **55 passed**. Four of those tests exercise the actual local TLS service handler using ephemeral mTLS certificates. The plugin was re-tested in this distribution: **123 Node tests passed**, strict TypeScript check passed, and production bundle passed. A separate Windows-only relay integration test passed on Dragon1: it imported an ephemeral client certificate into CurrentUser\\My without the Exportable flag, verified its private-key export policy, established mTLS to a pinned local mock gateway, exercised admission/renewal/release/ticket/health routes, and verified byte-exact SSE streaming. Test certificates were removed afterward; no test CA was installed in the Windows trust store. These tests do not prove production readiness.

## Required next release gates

1. Implement and test actual OpenCode 2.4.2 `session.hook("model.request")` capability propagation against a mock gateway.
2. Complete authenticated mTLS service client and server tests, including revocation.
3. Validate Windows Credential Manager retrieval using the exact intended service identity.
4. Implement OS/network isolation that denies every direct Strata path except the enforcing gateway.
5. Run multi-process and cross-machine adversarial tests, including partition, crash, replay, queue fairness, lease expiry, stale owner and malicious release.
6. Verify live provider entitlements and no-overage controls without exposing credentials.
7. Complete task-specific paired benchmarks with frozen fixtures and owner-reviewed artifacts.
8. Conduct independent security review and rollback drill.
9. Recompute release-tree hash, freeze artifacts and obtain owner approval.

Until these gates pass, do not install the service, change firewall/Strata settings, modify active OpenCode configuration, enable the plugin, or advertise the engine as production-ready.


## Repeatable Dragon1 baseline run — 2026-12-01

The new `scripts/verify-baseline.ps1` runner was executed end-to-end on Dragon1. It emitted timestamped `SMO_BASELINE_EVENT` records and completed all six stages successfully:

1. Plugin strict TypeScript check — PASS.
2. Production plugin bundle — PASS.
3. Plugin Node tests — 123 passed.
4. Python syntax compilation — PASS.
5. Serenity coordinator/gateway/service tests — 55 passed.
6. Windows CurrentUser\\My mTLS relay live mock integration — PASS; exact 97-byte synthetic SSE stream, pinned server identity, non-exportable client private key, and unauthorized/route rejection verified.

Final telemetry: `passed=6`, `failed=0`, `production_ready=false`, `owner_approval_required=true`.

This is a reproducible local/mock baseline, not an end-to-end production pass. The actual OpenCode 2.4.2 model.request hook invocation remains unproven because the available temporary profile still loaded MCPs from the original user configuration. That probe was stopped and is documented in `docs/host-integration/MODEL_REQUEST_HOOK_LIVE_PROBE_2026-12-01.md`. A genuinely isolated Windows account or VM is required for the next host test.

# coordinator host Model Admission Coordinator + Strata Gateway
Version: 1.0
Date: 2026-11-30
Status: **Architecture specification only. Not implemented, installed, or activated.**

## 1. Purpose and hard invariant

Enforce at most **one active OpenCode local-model child-agent session** across every authorized OpenCode client that can reach coordinator host's Strata endpoint.

This is a child-session admission guarantee, not merely a limit of one simultaneous GPU inference request. Strata's `parallel: 1` is a secondary safeguard, not the authority.

The guarantee is valid only if every Strata request path is forced through the coordinator host gateway. A client-side plugin lock alone cannot enforce a machine-wide rule.

## 2. Known environment and boundaries

- coordinator host hosts the JARVIS backend and Strata; JARVIS configuration currently identifies Strata's local OpenAI-compatible endpoint as `127.0.0.1:8081/v1`.
- OpenCode host hosts the OpenCode Desktop client; its exact Desktop runtime is 2.4.2.
- The plugin's local lease coordinates only one OpenCode host Windows user/profile. It is not the machine-wide authority.

## 3. Architecture

<escape>OpenCode clients (OpenCode host / other approved clients)
    |
    | 1. acquire queued admission + client/session capability
    v
coordinator host Admission Coordinator  <----> durable local SQLite state
    |
    | 2. lease ID + monotonic fencing token + opaque capability
    v
OpenCode plugin session hook
    |
    | 3. per-session baseURL + X-SMO capability/fence headers
    v
coordinator host Strata Gateway
    |
    | 4. validate capability AND current DB lease/fence
    | 5. proxy only to fixed local upstream
    v
Strata on 127.0.0.1:8081
</escape>

The coordinator and gateway should initially be one service/process on coordinator host, ideally within a separately testable JARVIS module/router. One authoritative process avoids distributed state replication. The database must reside on coordinator host's local filesystem, never on the SMB share.

### 3.1 Components

1. **Admission authority** — atomic lease/queue state, authentication, idempotency, renewal, cancellation, release, recovery and audit.
2. **Inference gateway** — OpenAI-compatible reverse proxy to a fixed Strata upstream; validates every child-agent capability against current authoritative lease state before forwarding.
3. **OpenCode client adapter** — obtains the lease, binds it to the exact child session, injects per-session gateway headers, and drains the child before release.
4. **Existing Strata service** — remains the inference engine. It is not itself the admission authority.

## 4. Exact OpenCode 2.4.2 integration seam

The pinned `@opencode/plugin@2.4.2` SDK exposes:

- `Context.session.hook("model.request", callback)`.
- `SessionModelRequest` includes `sessionID`, `agent`, `model`, `kind`, mutable `baseURL?`, and mutable `headers`.
- `SessionDomain` exposes the hook registration API.
- `ToolHooks["execute.before"]` includes `sessionID` and `agent`, which can support session-scoped safety checks.

This gives the plugin a supported mechanism to bind the lease to a specific child session's model traffic:

1. Obtain a coordinator lease before child creation.
2. Create the child session and obtain its actual session ID.
3. Store `sessionID -> {leaseId, fencingToken, capability, modelId}` in the plugin's private in-memory map.
4. Narrow child permissions before its first prompt.
5. In `session.hook("model.request")`, only for the mapped child session and expected local provider/model:
   - set `baseURL` to the coordinator host gateway's fixed URL;
   - add `X-SMO-Lease-ID`;
   - add `X-SMO-Fencing-Token`;
   - add `X-SMO-Capability`.
6. Never log the capability or request body.
7. If a child session is known to require a lease but the map is missing, coordinator status is unknown, or capability renewal fails, fail closed. Do not fall back to direct Strata.
8. After child terminal-state confirmation, release the exact lease and then remove the mapping.

**Evidence boundary:** the exact 2.4.2 SDK declarations prove these hook fields exist. The current real-host test proved plugin setup, tool transforms and cleanup, but did not yet exercise a real `model.request` hook against a local mock gateway. That mock-gateway test is mandatory before implementing the coordinator client.

## 5. Coordinator protocol

Use a fixed resource identifier such as `strata.local.child-agent`. Its capacity is hard-coded to one. Clients cannot request or override concurrency.

Recommended API:

| Operation | Endpoint | Contract |
|---|---|---|
| Enqueue/admit | `POST /v1/admissions` | Idempotent request; immediately grants if free, otherwise assigns FIFO ticket |
| Queue status | `GET /v1/admissions/{ticket}` | Returns only caller-owned ticket state |
| Cancel waiter | `POST /v1/admissions/{ticket}/cancel` | Cancels only caller-owned pending ticket |
| Lease status | `GET /v1/leases/{leaseId}` | Returns caller-owned lease state |
| Renew | `POST /v1/leases/{leaseId}/renew` | Owner + current fencing token only; bounded TTL |
| Release | `DELETE /v1/leases/{leaseId}` | Owner + current fencing token only |
| Recovery | Admin-only operation | Explicitly audited; never exposed to ordinary clients |

Admission request fields: `clientId`, `sessionId` (once known, or an idempotent client-generated request ID before creation), `taskId`, `modelId`, `resource`, `ttlSeconds`, `idempotencyKey`.

Grant response: opaque `leaseId`, monotonically increasing `fencingToken`, server UTC timestamp, bounded expiry, and a random 256-bit opaque capability. Store only a cryptographic hash of the capability. Never return another client's identity or session details in a busy response.

A FIFO queue is required if the product promises fairness. Use a coordinator-generated monotonically increasing `queueSequence`; promotion always chooses the smallest active sequence. A 409/retry-after polling loop alone is **not FIFO**.

## 6. Atomic state and fencing

Use a local SQLite database on coordinator host's local disk, with WAL, `synchronous=FULL`, bounded busy timeout and explicit schema migrations. Every admission, promotion, renewal, cancellation, release and recovery mutation runs inside a transaction started with `BEGIN IMMEDIATE`.

Required logical records:

- `resource_state`: resource ID, fixed capacity, current fencing counter, current lease ID, last observed server time.
- `leases`: opaque lease ID, resource, owner client ID, session ID, model ID, fencing token, capability hash, created/renewed/expiry timestamps, state.
- `queue`: ticket ID, unique queue sequence, owner client ID, idempotency key, request hash, state, creation/cancellation timestamps.
- `idempotency`: client + key unique pair, request hash and exact response.
- `audit`: opaque identifiers, timestamps, resource, model ID and outcome only.

Constraints:
- At most one active lease row per resource (enforced by transaction and unique/partial index).
- Fencing counter strictly increases on every new grant/recovery.
- Same idempotency key + same request returns the original result; same key + different request is a conflict.
- Release/renew require owner identity, lease ID and exact current fencing token.
- Stale, expired, superseded or replayed fencing tokens are rejected by the gateway.
- TTL is bounded by server policy; callers cannot extend it without limit.
- A client clock is never authoritative. Persist last observed UTC; a backward clock jump beyond tolerance freezes new grants and requires owner reconciliation.
- Do not force-steal merely because TTL elapsed. Expiry may fence old requests, but recovery must reconcile owner liveness/session state before granting a new child.

## 7. Gateway enforcement

- Fixed upstream only: `http://127.0.0.1:8081/v1` from coordinator host-local configuration. Never accept caller-supplied upstream URLs or arbitrary proxy targets.
- Permit only the required OpenAI-compatible paths/methods; initially chat completions and models discovery. Add embeddings only if explicitly needed.
- Enforce request size, streaming backpressure, connection/read timeouts and bounded concurrency.
- Validate capability hash, resource, lease owner, session ID, model ID, expiry and current fencing token against authoritative state **before every inference request**.
- A valid signature/capability alone is insufficient: the gateway must compare the token to the current lease row, so a stale owner is rejected immediately after fencing.
- Return a clear 401/403 for missing/invalid capability and 409 for stale fencing token. Never silently retry through direct Strata.
- Do not log prompts, tool outputs, API keys, capabilities, authorization headers or model responses.
- Health/status endpoints expose no secrets and do not reveal another client's session identifiers.

### 7.1 Direct Strata bypass is a release blocker

The guarantee is false if an OpenCode client can reach Strata directly.

Before release, inspect the exact coordinator host Strata executable/config and prove one of these enforcement options:
1. Strata's own API-key support is enabled with a secret available only to the gateway; or
2. host firewall/process isolation makes the gateway the only permitted client path; or
3. Strata binds to an isolated local interface/namespace accessible only through the gateway.

Do not assume API-key support or firewall behavior without testing the exact installed Strata build. All OpenCode local-model traffic that is meant to participate in this resource policy must use the gateway URL.

## 8. Child lifecycle and failure behavior

- Admission is acquired before creating a local child.
- The lease is associated with the exact child session ID before the first prompt.
- Permission narrowing occurs before the first prompt.
- A heartbeat renews only while the child is known active and the plugin can still prove ownership.
- If renewal fails or status becomes unknown: stop admitting new work, request child interruption, reject further child model requests, and do not release until terminal state is confirmed.
- The existing child-drain helper remains the required cleanup primitive.
- If host wait fails, retain the lease; an owner must verify the child is stopped before recovery.
- On plugin startup/reload, reconcile active coordinator leases against actual OpenCode sessions. Unknown session state means retain/fail closed, not auto-release.
- On coordinator restart, recover queue/lease state from durable SQLite; do not reset fencing counters.
- Network partition: old client may retain local state but gateway rejects requests when its capability/token is no longer current. No local OpenCode host-only fallback.
- A request timeout is ambiguous if a child may have executed tools; never blindly recreate/retry the child.

## 9. Security and deployment

- Bind coordinator/gateway only to a private interface or authenticated private overlay; never public internet.
- TLS and strong client identity (mTLS where feasible). Tailscale identity may be an additional boundary, not a substitute for per-lease authorization.
- Per-client credentials live in Windows Credential Manager/OS secret store; no static secret in source, JSON, command line, or environment.
- Capability is random, short-lived, session-bound, resource-bound and model-bound; stored hashed server-side and held only in memory client-side.
- Admin recovery is separate from ordinary release and leaves an audit event.
- Fixed allowlist of resources/models; no arbitrary commands, filesystem paths, or upstream URLs.
- Rate-limit admission, renewal and status calls.
- The database is local to coordinator host, not on SMB/UNC storage.

## 10. Required test matrix

### Coordinator state
- Two simultaneous arrivals: exactly one active lease; deterministic FIFO queue.
- Two OpenCode host OpenCode processes.
- OpenCode host + second Windows account.
- OpenCode host + another machine.
- Queue cancellation, client disconnect, process crash, coordinator restart.
- Idempotency replay and same-key/different-body conflict.
- Wrong owner, wrong session, wrong model, malicious release/renew.
- Expired token, stale fencing token, token replay after new grant.
- Backward clock jump, corrupt DB, busy/locked DB, disk full.
- Recovery after child wait failure; no automatic force-steal.

### Gateway
- Missing capability, invalid capability, expired capability and stale fence all rejected.
- Valid current capability forwarded to the exact local Strata upstream.
- Direct Strata request from a client without gateway credential rejected.
- SSRF/path traversal/arbitrary upstream attempts rejected.
- Streaming, client disconnect, slow consumer, upstream timeout and malformed response.
- No prompts, tokens or credentials appear in logs.

### OpenCode 2.4.2 client
- Local mock OpenAI-compatible server receives the exact lease/session/fence headers from `session.hook("model.request")`.
- Hook changes baseURL only for the mapped child session and expected local model.
- Parent session and cloud-model requests are unchanged.
- Missing map/renewal/network failure is fail-closed.
- Tool execution after lease loss is denied where supported; test the exact hook semantics.
- Registry rebuild, MCP refresh, plugin reload/unload and child cancellation.
- Child is drained before release; failed wait retains lease.

### Release gates
- Independent security review.
- Clean separate Windows-account/VM OpenCode 2.4.2 integration test.
- Verified direct-Strata bypass prevention.
- Owner review and explicit approval.
- Rollback dry run.

## 11. Implementation sequence

1. Read-only coordinator host runtime inspection: exact Strata executable/version/args, bind address, API-key support, firewall rules, JARVIS FastAPI deployment and port availability.
2. Implement coordinator service + SQLite schema behind a disabled feature flag; no Strata or OpenCode config changes.
3. Unit/property/concurrency tests for atomic admission, FIFO, idempotency, fencing and recovery.
4. Implement gateway with a fake upstream; test all rejection and streaming cases.
5. Add the OpenCode `model.request` hook client and a local mock-provider test proving header/baseURL propagation on exact 2.4.2.
6. Integrate gateway with the exact Strata build and prove direct access is blocked.
7. Cross-machine and adversarial tests.
8. Independent review, rollback drill, complete readiness gate.
9. Only after all gates pass, present a release candidate for explicit owner approval. No automatic install/activation.

## 12. Current decision

**Do not implement or deploy the coordinator yet.** The JARVIS working tree is already dirty, coordinator host is not connected as a managed device, and the exact Strata process/network/auth boundary has not been inspected. The design is ready for targeted review, but the implementation must begin with read-only coordinator host runtime discovery and a local mock-gateway proof of the OpenCode session hook.


---

## Implementation reconciliation — 2026-12-01

The original status and implementation sequence above describe the design-time state as of 2026-11-30. They are superseded by the implementation snapshot in this repository. The following components now exist in `serenity-engine/jarvis/smo/` and `opencode-plugin/`:

- SQLite-backed single-slot coordinator with owner-bound queue tickets, idempotency, monotonically increasing fencing, lease capability rotation, expiry quarantine and audited administrative recovery.
- Fixed-upstream Strata gateway with lease/model/fence/capability validation, durable in-flight permits, streaming response forwarding, bounded payloads and ambiguous-execution retention.
- Windows mTLS service prototype with certificate identity/role validation and Credential Manager secret retrieval.
- OpenCode plugin `model.request` hook and session-scoped baseURL/header router.
- Dragon1 Windows certificate-store relay with loopback bearer authentication, non-exportable CurrentUser\\My client-key usage, server chain/hostname/thumbprint checks, fixed route allowlist, bounded request bodies and SSE streaming.

### Reconciled verification

- OpenCode plugin: 123 Node tests passed; strict TypeScript check and production bundle passed.
- Windows relay: live local mock-gateway integration passed on Dragon1; 97-byte synthetic SSE stream was byte-exact; non-exportable key policy was verified; temporary client certificate was removed.
- Serenity coordinator/gateway/service: 55 Python tests passed, including four live local mTLS service tests.
- Actual OpenCode 2.4.2 model.request callback execution through a clean isolated host remains **unproven**. A recent probe unexpectedly loaded MCP servers from the original user's configuration despite a temporary profile; that run is invalid as isolation evidence and was stopped.

### Unchanged critical release gates

- Actual OpenCode child model request reaches the relay/gateway and proves lease/fence header propagation in a genuinely isolated Windows account or VM.
- Real Serenity certificate enrollment/trust, revocation and rotation.
- Direct-Strata bypass prevention and adversarial stale-fence tests against the deployed host boundary.
- Cross-machine crash, partition, queue, renewal, child-drain and recovery tests.
- Provider billing/quota/privacy/health evidence, owner-reviewed model benchmarks, independent security review, rollback drill and explicit owner approval.

This reconciliation changes no deployment or activation state. The service is not installed or started, the plugin remains disabled by default, and production readiness remains NO-GO.

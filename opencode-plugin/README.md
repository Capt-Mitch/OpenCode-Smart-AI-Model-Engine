# Smart Model Orchestrator — OpenCode 2.4.2

**Pre-release implementation snapshot. Disabled by default. Not approved for production activation.**

## Compatibility and entrypoint

- Primary tested host: OpenCode Desktop/server **2.4.2**.
- Exact SDK dependency: `@opencode/plugin@2.4.2`, pinned in `package.json` and `bun.lock`.
- Runtime gate accepts exactly 2.4.2; unknown, older, newer, prerelease, and missing versions fail closed.
- Root `index.ts` is the local-directory entrypoint. It exports a plain `{ id, setup }` adapter and delegates to the bundled implementation in `dist/index.js`.
- The adapter is disabled by default. Disabled setup returns before registering hooks, tools, skills, timers, listeners, background tasks, provider changes, or model requests.
- The historical OpenCode 2.2.0 compatibility package is archived separately at `../compatibility/opencode-2.2.0-archive`; it is not the canonical candidate.

## Build and verification

```powershell
bun install --frozen-lockfile
bun run typecheck
bun run build
node --test ./test/*.test.mjs
python ./test/windows_store_relay_integration.py  # Windows-only; creates and removes ephemeral test certificates
```

The Node test suite covers disabled inertness, exact-version compatibility, policy validation, tool interception/cleanup, model.request hook registration, child permission narrowing, content-safety checks, model ranking, quota/billing guards, benchmark evidence, remote admission, route fencing, and local/cloud lease behavior.

The separate Windows-only relay integration test imports an ephemeral client certificate into CurrentUser\\My without the exportable flag, verifies it can be used for mTLS, tests a pinned local TLS mock gateway, exercises control-plane routes and exact SSE byte streaming, and removes the test certificate. It does not install a test CA into the Windows trust store.

## Actual OpenCode 2.4.2 host integration evidence

The actual Desktop-bundled 2.4.2 host loaded the local plugin in an isolated temporary profile. Setup received version 2.4.2 and enabled test options. A probe observed the orchestrator tool registered, native `subagent` removed, unrelated tools preserved, transforms replayed after registry rebuilds, and cleanup restoring native delegation for subsequent snapshots.

The test profile was temporary and loopback-only. It was not a separate Windows account or VM. No model inference, child execution, provider authentication, or billing occurred. See `../docs/host-integration/REAL_HOST_INTEGRATION_VERIFICATION.md`.

## Routing and safety behavior

- Task-aware model eligibility and ranking.
- Explicit provider/model allowlists and billing classification.
- No metered billing unless explicitly authorized.
- Fresh quota, health, data-class, capability, context/output and benchmark evidence required.
- Child permissions narrowed before the first prompt.
- Native delegation paths intercepted in the tested host inventory.
- Cancellation/ambiguous child failures require terminal-state confirmation before lease release.
- Failed confirmation retains the lease for owner recovery.

## Concurrency boundary — production blocker

- Local lease coordinates OpenCode processes sharing the same local lease root.
- It does not coordinate another physical machine, another Windows account, or direct Strata clients bypassing OpenCode.
- The Serenity-side authoritative coordinator/gateway exists in this repository but the plugin's per-child-session `model.request` hook is not yet proven end-to-end against it.
- No global single-local-subagent guarantee may be claimed until gateway fencing and direct-Strata bypass prevention are independently verified.

## Release blockers

See `../docs/release/RELEASE_STATUS.md`. Do not add the plugin to active configuration or enable it until all release gates pass and the owner explicitly approves activation.


## Windows certificate-store mTLS relay baseline

gatewayRelay is an explicit opt-in configuration and remains disabled by default:

{
  "gatewayRelay": {
    "enabled": false
  }
}

When eventually enabled, it requires a bare HTTPS origin at the Serenity Tailscale IPv4 address on port 7443, plus the client and server certificate thumbprints. The client certificate must already be provisioned in the current Windows user's CurrentUser\\My store with Client Authentication EKU and a private key usable by that user. The relay does not export the private key. The server certificate must pass normal Windows chain and hostname validation and match the configured thumbprint.

The local relay token is generated at runtime, sent to the child process over stdin, and retained in memory only. It is not placed in process arguments, configuration files, logs, or telemetry. The relay binds to 127.0.0.1, supports only the fixed SMO health/admit/renew/release/cancel/ticket and chat-completion routes, enforces request bounds, and streams responses without buffering the SSE response. Telemetry records timestamps, event names, HTTP status and byte counts—not prompts, tokens, capabilities, or request bodies.

The local integration test has a narrowly scoped test-only switch that permits an untrusted local self-signed server certificate only when its exact thumbprint and hostname match. The production plugin never passes that switch. Certificate enrollment, revocation checking, rotation, remote Serenity service startup, actual OpenCode child-inference hook execution, and network-level direct-Strata denial remain release blockers.

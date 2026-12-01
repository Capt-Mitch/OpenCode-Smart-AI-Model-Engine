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
```

The test suite covers disabled inertness, exact-version compatibility, policy validation, tool interception/cleanup, child permission narrowing, content-safety checks, model ranking, quota/billing guards, benchmark evidence, and local/cloud lease behavior.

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

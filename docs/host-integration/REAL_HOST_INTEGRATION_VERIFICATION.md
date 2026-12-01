# Smart Model Orchestrator — Real OpenCode 2.4.2 Host Integration Verification
Date: 2026-11-30
Status: host integration pass. Release remains blocked.

## Summary

The actual OpenCode Desktop-bundled 2.4.2 executable successfully loaded and initialized the canonical staging Smart Model Orchestrator through its exact candidate-style configuration entry. This is the first real-host proof; prior unit/build evidence alone was insufficient.

## Root cause and correction

The canonical package previously had `package.json` exports/main targeting `dist/index.js`, but lacked a root-level `index.ts` entrypoint. The OpenCode 2.x local-directory plugin loader discovers a root `index.ts`/ `index.js` entrypoint. The host logged the directory but did not execute the intended setup reliably through the old entrypoint shape.

Added `plugin/index.ts` as a plain OpenCode plugin object:
- stable plugin ID `smart-model-orchestrator`;
- `setup(ctx)` delegates to the bundled implementation's `setup(ctx)`;
- preserves OpenCode's `ctx.options` contract and the bundled implementation as the single policy/control implementation;
- no diagnostic side effects in the production entrypoint.

The root adapter is deliberately plain `{ id, setup }` at the host boundary rather than requiring the host's local-directory loader to interpret the SDK's `Plugin.define` wrapper.

## Exact host test

- Executable: actual Desktop-bundled OpenCode CLI v2.4.2.
- Isolated profile: `%TEMP%\smo-opencode-isolated-profile`.
- Server: loopback only, 127.0.0.1:17447.
- Isolated home, config, data, cache and state; no active global OpenCode config, credentials files, MCP servers, or project instructions were loaded.
- Candidate-style plugin entry used the exact absolute Windows path in forward-slash form:
  `<ABSOLUTE_STAGING_PLUGIN_PATH>`.
- Plugin options were copied from the staged candidate and enabled only in the temporary test profile.
- Host log confirmed the local directory entrypoint was loaded.
- A probe plugin registered after SMO inspected the real effective tool editor inventory.

## Observed active tool inventory

Across repeated registry rebuilds, the post-SMO probe observed:
- `smo_orchestrate_delegate`: present.
- native `subagent`: absent.
- native `task`: absent in the actual v2.4.2 baseline inventory (adapter removal remains defensive).
- unrelated built-in `read` and other tools: preserved.

The adapter therefore intercepted the native delegation route present in this exact host build. The plugin's tool transform was replayed on repeated effective-registry rebuilds and continued to enforce the same result.

## Unload and cleanup test

The isolated config was changed from `[SMO, post-load probe]` to `[post-load probe]` while the server remained running. OpenCode emitted `config.updated`, unloaded SMO and ran its cleanup. The post-load probe then observed a new effective inventory:
- `smo_orchestrate_delegate`: absent.
- native `subagent`: restored.
- unrelated `read`: preserved.

This confirms transform disposal/rebuild behavior for new tool snapshots. It does not claim that already-running requests have their captured tool snapshots retroactively revoked.

## No external execution

- No model prompt or inference request was sent.
- No child subagent was created or executed.
- No external provider account or provider credential was accessed.
- No provider billing or usage occurred.
- No MCP server was configured in the isolated profile.
- Test server process was stopped; port 17447 confirmed not listening.

## Post-host build and test results

After restoring the non-diagnostic production root entrypoint:
- Strict TypeScript check: PASS.
- Production bundle: PASS; 59.24 KB.
- Canonical plugin tests: **107 passed, 0 failed, 0 skipped**.
- Candidate policy validator: PASS; 71 exact model-policy entries.
- Config-toggle tests: **7 passed, 0 failed, 0 skipped**.

The unit suite includes the exact 2.4.2 compatibility gate, fail-closed unsupported-version behavior, disabled inertness, transform registration/rollback, and child-drain/lease retention tests.

## Active-state integrity



Candidate remains `enabled=false`. Readiness remains `ready=false`, `ownerApproved=false`, `activationAllowed=false`. No active config, global AGENTS, provider credentials, provider connections, Strata service/config, or model was changed.

## Remaining release blockers

1. coordinator host-side authoritative single-slot coordinator and Strata gateway fencing.
2. Cross-machine, multi-account, direct-Strata bypass, crash, partition, replay, malicious release, owner recovery and FIFO fairness tests.
3. Provider health/quota/terms/data-classification/no-paid-overage evidence and owner verification.
4. Owner-reviewed task benchmarks and local coder model qualification.
5. Full security/privacy review and rollback drill.
6. Additional exact-host lifecycle coverage for MCP refresh and every possible alternate native delegation entry point.

**Decision: OpenCode 2.4.2 local plugin loading and effective delegation interception are now verified. The model switcher remains NOT READY, NOT INSTALLED, NOT ACTIVE, and NOT APPROVED.**


## Isolation boundary clarification

The host test used separate temporary `USERPROFILE`/`HOME`, `APPDATA`, `LOCALAPPDATA`, OpenCode config, data, cache and state paths, and a minimal test config. It did **not** run under a separately created Windows account or VM. The 2.4.2 host also subscribed to the original account's `.opencode` and `.agents/skills` discovery directories; the log showed empty skill sources there and no additional user plugin was loaded. No MCP server was configured in the test profile, and no provider inference or billing occurred.

Therefore, the evidence proves that the actual 2.4.2 host loads the staged plugin, passes the configured options, applies the delegation tool transform, replays it on registry rebuilds, and cleans it up when removed. It does not replace a final clean OS-account/VM isolation pass or MCP-refresh lifecycle test. Those remain release gates.

The temporary profile was removed after the test. Port 17447 is closed. The active Desktop service remains running.


## Additional SDK seam discovery — coordinator design

The exact pinned 2.4.2 SDK declarations expose `session.hook("model.request")` with mutable `baseURL` and `headers`, scoped by session ID, agent, model and request kind. This is the planned way to attach a lease capability/fencing token only to the admitted child session's local-model requests. The hook itself has not yet been exercised against a local mock gateway; that is a mandatory test before coordinator implementation. Full design: `SERENITY_ADMISSION_COORDINATOR_IMPLEMENTATION_SPEC_v1.md`.

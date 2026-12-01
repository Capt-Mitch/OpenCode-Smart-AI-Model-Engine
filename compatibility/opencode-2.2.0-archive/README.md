# Smart Model Orchestrator — Standalone OpenCode V2 Plugin

**Staging-only. Not active. Do not enable.**

## Compatibility and build

- Target runtime: OpenCode v2.2.0 (OpenCode host).
- Exact host SDK: `@opencode/plugin@2.2.0`, pinned as a runtime dependency.
- The package uses official SDK declarations from its own staging `node_modules`; no handwritten ambient SDK declarations participate in typechecking.
- Build: `bun run build`.
- Strict typecheck: `bun run typecheck`.
- Tests: `bun run test` (builds first, then runs Node's test runner).
- The build emits `dist/index.js`; SDK imports remain external and resolve from the plugin's pinned dependency.
- No OpenCode installation files, active config, credentials, provider connections, or model services are modified.

## Package layout

- src/index.ts: thin OpenCode adapter.
- dist/index.js: bundled runtime entrypoint.
- core/: provider-neutral policy, benchmark gates, catalogue projection, child permissions and cross-process lease coordinators.
- skills/: packaged OpenCode skills.
- test/: provider-neutral and adapter lifecycle tests.
- policy.schema.json / policy.example.json: owner policy contract and safe example.
- bun.lock: exact dependency resolution.

## Routing behavior

- Disabled by default through plugin option `enabled: false`.
- Disabled setup returns before registering hooks, tools, skills, timers, listeners, background tasks, provider changes, or model requests.
- When enabled after all release gates and owner approval, `orchestrate_delegate` selects a task-qualified model and explicit OpenCode subagent, then creates a linked child session with `parentID`.
- Child permissions are narrowed using the documented `ctx.session.update` API before the first child prompt is sent.
- Every candidate must pass active provider/model status, owner billing classification, fresh quota, health, data-class, capabilities, context/output limits, and exact-model-revision benchmark evidence.
- Subscription-included xAI is distinct from xAI API-key billing. Never infer billing class from provider ID or model catalogue visibility.
- Metered API usage is denied by default.
- Local Strata inference uses a single atomic cross-process lease across OpenCode processes for the same Windows user on OpenCode host.
- Cloud concurrency uses separate cross-process provider slots and a global ceiling.
- Cancellation interrupts the child and waits for termination before releasing its lease.
- Skills are guidance only; code enforces the policy.

## Native delegation bypass controls — integration gate remains

When enabled, the adapter removes the known native OpenCode `task` and `subagent` tool IDs from the tool registry so ordinary model tool calls cannot bypass the orchestrator lease. The orchestrator tool also rejects nested delegation from a subagent, preventing a child from waiting on a local lease held by its own parent.

These controls are covered by adapter lifecycle tests, but the actual tool inventory and behavior still need verification against a real OpenCode v2.2.0 server. Do not claim the permanent one-local-subagent rule is globally enforced until the live registry confirms all delegation entry points are covered and concurrent-server tests pass.

The current local wait strategy polls the single lease slot. It prevents overlap but does not guarantee FIFO fairness. FIFO fairness is a future hardening gate.

The lock favors safety over availability. A process crash after atomic lock-directory creation but before writing owner metadata can leave an ambiguous empty directory. The system fails closed rather than assuming it is stale; manual recovery must first verify that no local model child is running. Do not delete an ambiguous lock automatically.

Lock scope is one Windows host and user profile. It does not coordinate a second physical machine or a direct Strata client that bypasses OpenCode.

## Verification status

- Exact v2.2.0 SDK installed in staging and strict TypeScript typecheck passes.
- Production bundle builds and imports under Node.
- Adapter lifecycle tests verify disabled inertness, host-version fail-closed behavior, skill/tool registration, native delegation-tool removal, nested delegation rejection, cleanup and rollback.
- Provider-neutral tests do not require credentials, network access or inference.
- No live OpenCode server integration test has been run.
- No provider/model has a completed benchmark qualification.
- xAI entitlement/quota, Go extra usage guard, free provider entitlements and live health remain gated by owner/account evidence.
- Security review, real multi-server concurrency tests, crash-injection, FIFO queue, provider quota adapters and OpenCode upgrade matrix remain outstanding.

Do not add the plugin to active config or enable it until every release gate is passed and the owner explicitly approves activation.

# Smart Model Orchestrator — Standalone OpenCode Plugin Architecture

**Status: staging only; design and skeleton work. Not installed, not referenced by active OpenCode config, and not enabled.**

## Confirmed local environment facts

- OpenCode CLI on OpenCode host: v2.2.0.
- opencode auth list reports stored credentials for xAI and OpenCode Go. No credential values were read or exported.
- opencode models lists xAI Grok models including xai/grok-4.7, xai/grok-4.6, xai/grok-4.5, xai/grok-4.3, and dated Grok 4.20 variants.
- The inspected opencode.json only declares Strata as a custom provider; xAI is supplied through OpenCode's auth/provider integration, not a hand-written providers.xai block.
- Credential presence and model catalog visibility do not prove current subscription entitlement, weekly quota, successful model access, or whether the saved xAI credential is OAuth/subscription-backed versus API-key billing. Do not inspect or export secret values. Determine non-secret auth mode/entitlement only through supported OpenCode metadata and user-visible account status. No paid test request is authorized by this staging task.

## Design decision: independent core, thin OpenCode adapter

Keep the product as a standalone package under this staging tree, with these separations:

1. core/: provider-neutral task classification, eligibility, quality ranking, fallback policy, quota state machine, audit events, and concurrency contracts. No OpenCode imports.
2. adapters/opencode-v2/: the only layer importing @opencode/plugin; uses documented V2 server plugin APIs and is version-pinned/compatibility-tested.
3. providers/: capability/metadata adapters for OpenCode's existing provider catalog and optional external free providers. Never store provider credentials in this package.
4. skills/: human-readable agent operating instructions; skills advise agents but do not enforce security, billing, or concurrency.
5. policy/: owner-controlled defaults, provider allowlists, data classifications, and task priorities. No model may edit governing policy.
6. tests/: core unit tests, adapter contract tests, fake providers, race tests, integration tests, and release compatibility matrix.

## OpenCode V2 extension points confirmed in official docs

- Plugin entry point: Plugin.define({ id, setup(ctx) }); setup can return cleanup.
- ctx.provider.list/get, ctx.model.list/default, and provider/model transforms.
- ctx.session.create/get/list/switchModel/prompt/wait/context/remove.
- ctx.session.create({ parentID }) is supported by the API and creates a linked child at the parent's location. Child sessions inherit permissions in effect at creation. Verify exact SDK input types against the installed 2.2.0 package before implementation.
- ctx.skill.list/transform/reload allows plugin-provided skill registration; global/project SKILL.md directories are also a supported separate distribution mechanism.
- ctx.storage persists JSON scoped to a plugin ID. It is not a cross-process lock service and must not be used as proof of global concurrency.
- Tool registrations use ctx.tool.transform; tool executors receive an AbortSignal.
- experimental.model.resolve is restricted to another model from the same provider. It cannot route Grok to a free provider or local Strata.

## Routing policy (owner's desired default)

| Work type | Preferred order |
|---|---|
| Research / R&D / architecture / independent review | Existing xAI Grok subscription-backed access when confirmed entitled and available; then strongest qualified free cloud model; then local Qwen reasoning model |
| Coding / debugging / code generation | Local Qwen Coder when installed, compatible and validated; then strongest qualified free cloud coding model; then another owner-authorized model |
| Deep local reasoning | Existing Strata Qwen reasoning model |
| Routine work | Lowest-cost qualified model satisfying capability and privacy requirements |

Do not assume Grok API-key use is covered by a consumer subscription. However, do not wrongly demote the user's existing xAI OpenCode auth integration to API-only: inspect its non-secret auth mode and test subscription entitlement through supported account surfaces. Only mark it as included-subscription capacity when that evidence confirms it. If the existing integration is an API key, treat it as metered and block it unless the owner separately authorizes spend.

## Subagent model execution

- Use supported linked child sessions with parentID, not ad-hoc HTTP endpoints or fake subagent IDs.
- Set child model explicitly using ctx.session.switchModel before prompting.
- Parent-child permission inheritance is documented; test the actual child context, tools and permissions on OpenCode 2.2.0.
- Local subagents: exactly one active local-model subagent globally for the configured machine/service scope, across all OpenCode sessions and all local providers. Other local work queues FIFO. Cloud children may execute concurrently under provider-specific and global cloud limits.
- A local semaphore in one plugin process is not enough. Implement a Windows cross-process atomic lease coordinator with crash recovery and stale-owner validation; if that cannot be proven robustly, keep local child spawning disabled.
- Never release a local lease until child completion, confirmed interruption, or a safe stale-lease recovery decision. Cancellation and crash recovery are first-class states.

## Update resilience

- Core contains no OpenCode SDK dependency.
- Adapter has an explicit supported OpenCode version range and a compatibility contract suite.
- Pin @opencode/plugin to the exact SDK version validated with OpenCode 2.2.0; do not guess a version.
- Avoid undocumented endpoints, monkey patches, internal imports, and direct edits to OpenCode installation files.
- On unknown OpenCode version/API mismatch, adapter reports incompatible and disables routing; it must not fall back to unsafe behavior.
- Keep provider catalog discovery and scoring data schema-versioned independently of OpenCode.
- Add upgrade tests against each OpenCode release before changing the supported range.

## No-spend, privacy and integrity controls

- Metered billing is denied by default, regardless of provider priority.
- Existing xAI connection can be selected as subscription capacity only after supported auth metadata confirms the billing path and remaining included quota is known.
- Unknown quota is not equivalent to unlimited quota.
- Free provider quality is evaluated per task, with tool-call, structured output, streaming, context, latency, reliability and privacy evidence.
- Data-class policy blocks sending sensitive content to providers not explicitly approved for that class.
- No prompt, source code, credential, or full response content in routing telemetry.
- Model-produced content is untrusted and cannot modify policies, quotas, provider allowlists, plugin settings, or its own permissions.

## Activation rule

The package remains inert and unreferenced by active config until the full design, implementation, provider tests, concurrency tests, security review, update-compatibility review, and owner acceptance are complete. Activation is a separate owner-approved change with a fresh backup and rollback plan.


## Expanded provider preference and task boundaries

- Research/R&D: xAI SuperGrok OAuth provider priority 0, then OpenCode Go included-subscription provider priority 1, then the strongest qualified free cloud model, then local Strata Qwen reasoning.
- Coding/debugging/testing: local Qwen Coder first once installed/registered/benchmarked; then qualified OpenCode Go coding models (Kimi K2.7 Code); then qualified free cloud coding models. The Strata base reasoning model and direct Grok are task-allowlisted away from code tasks.
- Provider priority is only a preference within the same billing tier. Models must still pass owner data-class, quota, no-paid-overage, availability, health, tool capability, context and benchmark-quality gates. Within a preferred provider, task benchmark score selects the model.
- Current OpenCode Go usage quota is shared across rolling 5-hour, weekly and monthly meters. The documented usage endpoint exists, but the V2 plugin SDK has no credential-read API; do not scrape the auth DB. Keep quota unknown until a supported secure auth route is implemented.
- Global cloud concurrency defaults to four cross-process slots, with one slot per provider by default. Local inference retains its own single cross-process slot.


## Verified implementation references (2026-11-30)

- OpenCode plugin SDK exact v2.2.0 source tag: https://github.com/anomalyco/opencode/tree/v2.2.0/packages/plugin
- Exact package metadata: https://raw.githubusercontent.com/anomalyco/opencode/v2.2.0/packages/plugin/package.json
- Installed SDK declarations are pinned to `@opencode/plugin@2.2.0` and are used directly for strict TypeScript checking. No ambient hand-authored SDK stubs are included in the compile.
- Official server plugin docs: https://opencode.ai/docs/build/plugins/server/ (plugin setup, transforms, tools, skill registration, session permissions and child sessions).
- OpenCode's documented tool editor supports removing effective tool names. The adapter removes the known native delegation IDs `task` and `subagent` when enabled, then exposes `orchestrate_delegate` as the controlled path. The exact live tool inventory still requires a successful authenticated session-level integration test.
- Child permissions are updated with `ctx.session.update` before the child receives its first prompt. If child creation succeeds but permission narrowing fails before prompt submission, the empty child is removed. If prompt submission has begun but delegation fails, the child is interrupted and drained before the concurrency lease is released.
- A parent cancellation detected after child permissions are updated is checked again before the first prompt; no new work is submitted after cancellation.
- The current local admission loop inspects lock state before attempting atomic acquisition. An ambiguous/incomplete lock state now fails closed immediately instead of being treated as an ordinary occupied slot.

## Correct local coding model reference

The intended Strata coder is the ISTA-DASLab GSQ-RCO expert-pruned build, not a separate Qwen-branded Coder-Next checkpoint:

- Repository: https://huggingface.co/ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-Coder-GGUF
- Strata's current model catalogue lists ISTA-DASLab Qwen3.8-Flash-Next Coder IQ1_M as the coding variant: https://github.com/kossum/strata
- Model card: two required shards, approximately 29.6 GB resident transformer weights plus 28.8 GB disk-served n-gram lookup shard (58.4 GB total). It reports 75.60 SWE-bench Verified and 86.28 LiveCodeBench v6 versus 82.80 / 87.43 for the BF16 base; these are publisher-reported figures, not independently reproduced here.
- The coder model is not registered in the candidate routing policy yet. Wait for the download-only task to finish, inspect Strata's actual registered model ID and health, then add an exact task-scoped model policy. Do not guess an ID or change the existing unpruned reasoning model.

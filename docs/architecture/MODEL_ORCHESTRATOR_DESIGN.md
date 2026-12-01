# OpenCode Smart Model Orchestrator — Design Baseline

**Status:** Staging design only. Not installed, not enabled, and not referenced by the active OpenCode configuration.
**Target runtime inspected:** OpenCode v2.2.0 on OpenCode host (Windows).
**Active configuration:** `%USERPROFILE%\.config\opencode\opencode.json` (protected; unchanged).

## Owner intent

Build a task-aware model router that uses the strongest eligible model for each task while minimizing incremental cost, preserving local-first coding, and preventing local-model overload. Research/architecture/review should use the owner's supported paid subscription capacity first when genuinely available; otherwise use the best qualified free cloud model. Coding should prefer the local Qwen Coder model. The existing local Qwen reasoning model remains separately selectable.

## Current verified state

- OpenCode CLI version observed: v2.2.0.
- Global config currently declares a custom `strata` provider at `http://127.0.0.1:18081/v1` and one model ID, `qwen3.8-flash-next-q2_0`.
- CLI model inventory included Ollama models, OpenCode / OpenCode Go models, and xAI catalog entries. Catalog visibility alone does not prove credentials, entitlement, quota, or successful API access.
- The active config currently has no Google, Groq, OpenRouter, Cloudflare, Cohere, NVIDIA, or SambaNova provider configured.
- Global `AGENTS.md`, `CORE.md`, and `opencode.json` are protected by existing policy. Do not edit active originals as part of staging.
- The active plugin list contains envsitter-guard, opencode-agent-memory, and a local opencode-mem fork. No Oh My OpenCode plugin was found in the inspected global plugin list.

## Required architecture

1. **Task classifier:** Explicit task categories and confidence; uncertain classifications use conservative defaults.
2. **Provider/model inventory:** Merge OpenCode's catalog, models.dev metadata, explicitly configured custom endpoints, and official provider catalogs. Track evidence timestamp, model ID, API compatibility, context, tool support, cost, data terms, quota, and health.
3. **Eligibility gates:** Credentials, subscription entitlement, no-spend policy, data classification, required capabilities, context, provider status, and rate/quota availability. A model failing a gate is not ranked.
4. **Task-aware ranker:** Hard minimum capability threshold, then evidence-weighted task quality. Tie-break with reliability, latency, remaining included quota, and cost. Do not treat raw popularity or catalog order as quality.
5. **Routing policy:** R&D uses supported included paid subscription capacity first (Grok if actually accessible), then best eligible free cloud models, then local reasoning fallback. Coding prefers validated local Qwen Coder; local Qwen reasoning remains a distinct role. Never spend API credits without explicit authorization.
6. **Concurrency manager:** One global local-subagent slot across local providers and sessions in the machine/service scope. Cloud concurrency is independently bounded by provider/model limits and a global ceiling. Use fair queues, cancellation, leases, crash recovery, and stale-slot reclamation.
7. **Fallback/circuit breakers:** Respect retry-after and quota headers; avoid retry storms; do not switch privacy or billing class silently; distinguish pre-response transport failure from partial generation.
8. **Observability:** Explain model choice and fallback using non-sensitive metadata only. Never log prompt text, source code, secrets, or credentials.
9. **Control plane:** Manual model pin, local-only mode, cloud-disabled mode, per-provider enable/disable, no-spend hard guard, and explicit activation gate.
10. **Evaluation:** Owner-approved representative R&D, coding, tool-use, instruction-following, long-context, and failure tests. Scores are versioned and evidence-backed.

## Key implementation constraint

OpenCode's native model catalog/selector discovers models and lets sessions/agents choose them; that alone is not a task-quality orchestrator. The implementation must use supported OpenCode v2 plugin/server APIs or a separately tested adapter. Do not monkey-patch OpenCode internals or rewrite provider requests through undocumented hooks.

## Out of scope

- No changes to JARVIS runtime.
- No change to active OpenCode config, global AGENTS.md, CORE.md, trust hashes, permissions, memory plugins, or running services.
- No automatic account connections, API key creation, paid API use, plugin installation, provider activation, model-server changes, or model download by this staging work.
- OpenCode's separate Qwen Coder download task is limited to placing a verified model artifact in Strata's existing model store on coordinator host; no server activation or OpenCode model switch.

## Activation gate

The candidate remains inert until implementation, independent review, tests, and explicit owner approval are complete. Activation is a separate change with a fresh backup, recorded decision, rollback plan, and post-activation verification.


## OpenCode v2.2.0 extension-point findings (2026-11-30)

- The documented V2 server plugin API exposes provider/model inventory and transforms, agent/tool transforms, session create/switchModel/prompt/wait operations, and plugin-scoped durable storage.
- The experimental `model.resolve` hook is documented as only allowing a request to switch to another model from the SAME provider. It cannot be the sole cross-provider router.
- A supported custom router tool can inspect model/provider inventory and orchestrate a child session only if the exact session-create/parent-child semantics and inherited permissions are verified against v2.2.0. Do not assume a child created through the public session API is equivalent to OpenCode's native subagent child.
- OpenCode's proposed `experimental.subagent_concurrency` feature is per parent session, not global across sessions. The relevant PR is still marked open, and the published config docs inspected do not list the keys. Do not rely on it being present in the installed v2.2.0.
- A true global local-subagent limit therefore needs a shared coordinator/lease mechanism that spans sessions and, if multiple OpenCode server processes are possible, spans processes too. Plugin-scoped storage alone is not sufficient proof of cross-process coordination.
- Do not monkey-patch OpenCode internals, depend on undocumented private endpoints, or claim global enforcement until concurrent multi-session tests prove it.

## Implementation sequencing

1. Build and test a pure selection-policy core and a process-local FIFO semaphore in isolation.
2. Add a cross-process Windows-safe lease/lock implementation only after its crash recovery and race behavior are independently tested.
3. Build the OpenCode V2 plugin adapter using documented APIs; prove parent-child session semantics, permission inheritance, cancellation, and child result delivery before using it for real subagents.
4. Keep the active config untouched. The candidate config may reference the plugin only after all integration tests pass.

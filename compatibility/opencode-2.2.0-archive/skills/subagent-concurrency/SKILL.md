---
name: subagent-concurrency
description: Apply the single-local-subagent rule and safe cloud-subagent scheduling.
metadata:
  opencode/autoinvoke: false
---

# Subagent concurrency

- The required policy is at most one local-model subagent executing at a time across all concurrent OpenCode sessions on the same machine, regardless of local provider/model.
- When more parallel workers are needed, use independently qualified cloud models only when their billing, quota, privacy/data-class and task-quality gates pass.
- The current plugin lease enforces one local child only for work admitted through the orchestrator. Native OpenCode task/subagent bypass paths are not yet proven blocked. Do not claim global enforcement until those paths are guarded and multi-server tests pass.
- Additional local requests currently wait by polling the atomic lease. This prevents simultaneous local admission but does not guarantee FIFO fairness. Never describe it as a fair FIFO queue until implemented and tested.
- A cancelled queued request must exit without acquiring a lease. A running local child keeps its lease until completion or confirmed interruption; never release it merely because the parent stopped waiting.
- On process crash/restart, stale recovery requires validated same-host process identity. PID alone is insufficient because Windows can reuse PIDs.
- If lease state is unavailable, corrupt, ambiguous or inaccessible, fail closed. Do not delete ambiguous lock state automatically.
- A process-local mutex is not sufficient. The lease is shared across processes through atomic filesystem admission.
- Skills are guidance only. Hard concurrency enforcement belongs in plugin code, and the plugin is not production-ready until every delegation path is covered.

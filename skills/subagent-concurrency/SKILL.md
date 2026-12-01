---
name: subagent-concurrency
description: Apply the one-local-subagent-at-a-time rule and safe parallel cloud-subagent scheduling.
metadata:
  opencode/autoinvoke: false
---

# Subagent concurrency

- A local-model subagent occupies the single global local-subagent slot, regardless of which local provider/model it uses.
- At most one local subagent may be executing at a time across concurrent OpenCode sessions in the same machine/service scope.
- Additional local subagent requests wait in a fair FIFO queue. Never start a second local subagent because a different parent session, plugin instance or provider requested it.
- Cloud subagents are independent of the local slot, but must respect per-provider/model concurrency and a global cloud ceiling.
- Every admission must be cancellable. A cancelled queued request is removed without blocking later waiters.
- A running local child keeps its lease until completion or confirmed interruption. Do not release a lease merely because the parent stopped waiting.
- On process crash/restart, recover stale leases only after validating owner process identity and lease age. PID alone is insufficient because Windows can reuse PIDs.
- If cross-process lease state is unavailable, corrupt, ambiguous or inaccessible, fail closed: do not start another local subagent.
- A process-local mutex is not sufficient. Do not claim global enforcement until race tests across at least two independent OpenCode server processes pass.
- This skill does not enforce concurrency; the plugin lease coordinator must enforce it.

- Cloud children use a separate cross-process global pool (default four) plus a per-provider pool (default one per provider). When a provider is saturated, release the global slot before waiting so other providers can use it.
- Local and cloud slots are separate. Lock scope is the same Windows host and user profile; it does not coordinate direct inference clients or another physical machine.
- Stale locks are never reclaimed by age alone. Explicit recovery requires confirmed process absence or verified PID reuse; if the inference backend may still be running, do not recover until it is confirmed idle.

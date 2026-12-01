---
name: model-orchestration
description: Select and delegate work to the best eligible Grok, free cloud, or local Qwen model using the owner's routing and safety policies.
metadata:
  opencode/autoinvoke: false
---

# Model orchestration

Use the Smart Model Orchestrator policy when choosing models or delegating work.

1. Classify the work: research/R&D, architecture, review, coding, debugging, testing, reasoning, or routine.
2. For research, architecture and independent review, prefer the owner's existing xAI Grok subscription-backed OpenCode access when its auth mode, entitlement and remaining included quota are confirmed. If not eligible, select the strongest task-qualified free cloud model. Fall back to the local Qwen reasoning model only after cloud candidates are exhausted or disallowed.
3. For coding, debugging and code generation, prefer the separately installed and validated local Qwen Coder. Keep the existing Strata Qwen reasoning model as a separate selectable model. If the coder is unavailable, use a qualified free cloud coding model.
4. Never assume a stored credential means quota is available. Never treat xAI API-key billing as covered by a consumer subscription. Metered API use is prohibited unless the owner explicitly authorizes it.
5. Rank candidates by measured task-specific quality, tool-call reliability, context/output capacity, compatibility, privacy/data terms, health, rate limits and remaining quota. Availability alone is not a quality score.
6. Use no more than one local-model subagent concurrently across all sessions and local providers. Queue other local subagent work. Cloud subagents may run concurrently only within verified provider and global limits.
7. Never silently change data classification, billing class, provider, or model. Explain fallback and why it happened.
8. Do not expose prompts, source code, credentials or full model outputs in routing logs.
9. Skills are guidance, not enforcement. The plugin's hard billing, privacy and concurrency gates must reject unsafe requests even if a model asks otherwise.
10. If the orchestrator is disabled, incompatible, or uncertain, do not imitate its guarantees. Use ordinary OpenCode model selection and tell the owner the orchestrator is unavailable.

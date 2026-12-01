---
name: model-orchestration
description: Select and delegate work to the strongest eligible model using task-specific quality, capability, privacy, billing, and availability evidence.
metadata:
  opencode/autoinvoke: false
---

# Model orchestration

1. Classify work as research/R&D, architecture, independent review, coding, debugging, testing, reasoning, or routine.
2. Build an eligible candidate set before ranking. Hard gates include exact provider/model allowlist, enabled state, supported host version, current health, fresh quota, approved billing class, data classification, context/output capacity, required tools/structured output/streaming, and current task-specific benchmark evidence.
3. Apply owner-defined tier priorities only among eligible candidates. A subscription tier, genuinely free cloud tier, and local inference are distinct billing and privacy classes.
4. For research/architecture/review, prefer explicitly approved subscription capacity, then the best qualified genuinely-free cloud candidate, then local reasoning. For coding/debugging/testing, prefer a separately benchmark-qualified local coder, then qualified free cloud coding candidates, then explicitly approved subscription capacity.
5. Rank within each allowed tier using measured task-specific quality, tool-call reliability, latency, context/output fit, privacy terms, health and remaining quota. Popularity and catalogue availability are not quality evidence.
6. Never assume stored credentials imply entitlement or remaining quota. Never treat consumer subscription access as API billing credit.
7. Metered billing and paid overage are prohibited unless the owner explicitly authorizes them. Never silently change billing class, provider, or model.
8. Unknown or stale quota, health, privacy, data permissions, or capability means ineligible. Fail closed rather than guessing.
9. Never log prompts, source code, credentials, capability tokens, or full model outputs.
10. If the engine is disabled, incompatible, or uncertain, do not imitate its guarantees. Tell the owner the orchestrator is unavailable.

Skills are guidance, not enforcement. Hard billing, privacy, and concurrency gates must reject unsafe requests even if a model asks otherwise.

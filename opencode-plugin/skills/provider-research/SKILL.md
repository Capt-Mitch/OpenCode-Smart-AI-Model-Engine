---
name: provider-research
description: Discover and evaluate paid-subscription and genuinely free cloud model providers for OpenCode without enabling accounts or incurring charges.
metadata:
  opencode/autoinvoke: false
---

# Provider research

When researching a provider or model:

1. Prefer current official provider documentation, pricing, model catalogues, rate-limit pages, data-use/privacy terms and OpenCode integration documentation.
2. Distinguish subscription-included capacity, genuinely free tier, trial credits, metered API, and local inference. Never collapse these billing types.
3. For the owner's xAI setup, inspect OpenCode's existing provider/auth metadata without exporting credentials. A stored xAI auth record and visible Grok model IDs are evidence of setup/catalogue visibility, not proof of subscription quota or API billing class.
4. Never call a paid endpoint just to test it unless the owner explicitly approves that spend. Use read-only metadata and the owner's own account UI where possible.
5. Record exact model IDs, context/output limits, tool calling, structured output, streaming, rate limits, quota reset semantics, privacy/data retention/training terms, geographic restrictions and OpenCode compatibility.
6. Treat temporary trial credits as temporary trials, not durable free capacity. Exclude providers requiring payment methods or paid credits from the genuinely-free pool unless a no-cost allocation is verified.
7. Benchmark task-specific quality with a fixed, versioned evaluation suite. Label anecdotal/community reports as such.
8. Store the source URL, access date, claim supported, uncertainty and next verification date for every material claim.
9. Do not connect accounts, create keys, change config, install providers, or enable models during research.

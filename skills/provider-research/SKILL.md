---
name: provider-research
description: Discover and evaluate model providers using primary sources without enabling accounts or incurring charges.
metadata:
  opencode/autoinvoke: false
---

# Provider research

1. Prefer current official provider documentation, pricing, model catalogues, rate-limit pages, data-use/privacy terms, and OpenCode integration documentation.
2. Distinguish subscription-included capacity, genuinely free tier, temporary trial credits, metered API, and local inference. Never collapse these billing classes.
3. Inspect authentication metadata only through supported secure interfaces. Never export, print, copy, or store credential values, cookies, tokens, or auth files.
4. A stored credential and visible model catalogue are evidence of setup/catalogue visibility, not proof of entitlement, quota, or billing class.
5. Never call a paid endpoint just to test it unless the owner explicitly approves the spend. Prefer read-only metadata and user-visible account controls.
6. Record exact model IDs, context/output limits, tool calling, structured output, streaming, rate limits, quota reset semantics, privacy/data retention/training terms, geographic restrictions, and host compatibility.
7. Treat temporary trial credits as temporary trials, not durable free capacity. Exclude providers requiring payment methods or paid credits from the genuinely-free pool unless a no-cost allocation and no-paid-fallback behavior are verified.
8. Benchmark task-specific quality with a fixed, versioned evaluation suite. Label anecdotal/community reports as anecdotal.
9. Store source URL, access date, claim supported, uncertainty, and next verification date for every material claim.
10. Do not connect accounts, create keys, change configuration, install providers, or enable models during research.

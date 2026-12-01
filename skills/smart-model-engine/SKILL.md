---
name: smart-model-engine
description: Apply the Smart AI Model Engine's task-aware routing, eligibility, privacy, billing, and concurrency policies when working in OpenCode.
metadata:
  opencode/autoinvoke: false
---

# Smart AI Model Engine

Use this skill only as operating guidance. It does not grant machine access, provider entitlements, or enforcement authority.

## Task routing

1. Classify the task: research, architecture, review, coding, debugging, testing, reasoning, or routine.
2. Rank only models that pass every hard gate: exact provider/model allowlist, enabled state, supported host, health, fresh quota, approved billing class, data classification, context/output limits, required tools/structured output/streaming, and current task-specific benchmark evidence.
3. Research/architecture/review should prioritize the owner's explicitly approved subscription capacity, then qualified genuinely-free cloud models, then local reasoning. Coding/debugging/testing should prioritize a separately benchmark-qualified local coder, then qualified free cloud coding models.
4. A provider's popularity, model catalogue presence, stored credential, or advertised benchmark is not proof of current eligibility or quality.
5. Metered billing and paid overage are denied unless the owner explicitly authorizes them. Never silently switch billing class or provider.
6. If quota, health, privacy, data permission, or model capability is unknown or stale, reject the candidate. Do not guess.

## Data boundaries

- Classify data before delegation.
- Public-only cloud models receive only public data and no local files, shell, MCP, connected apps, or private context.
- Internal, confidential, and secret data remain local unless a specific provider/data path has been explicitly reviewed and approved.
- Never log prompts, credentials, capability tokens, or full model outputs.

## Concurrency and recovery

- Enforce at most one local child-agent inference at a time across the intended global scope.
- Use the authoritative Serenity coordinator and fencing gateway; a process-local mutex or local lock is not a machine-wide guarantee.
- A child retains its lease until terminal completion or confirmed interruption.
- Never free a permit because of timeout, parent cancellation, socket disconnect, or lease expiry alone.
- Ambiguous execution, gateway crash, coordinator outage, clock rollback, stale identity, or unknown state fails closed.
- No automatic retry after an ambiguous inference request.
- Break-glass recovery requires an authorized operator to verify the exact upstream child/request is stopped and to record a reason.

## OpenCode use

- Canonical plugin target is OpenCode 2.4.2 with exact SDK dependency lock.
- The plugin is disabled by default. Do not enable it based only on this skill.
- Do not bypass native delegation interception or route around the gateway.
- Follow the release checklist in `docs/release/RELEASE_STATUS.md`.

## Truthfulness

Distinguish verified facts, test-only evidence, assumptions, and hypotheses. Never report a host integration, provider entitlement, benchmark, or production guarantee unless it was actually observed.

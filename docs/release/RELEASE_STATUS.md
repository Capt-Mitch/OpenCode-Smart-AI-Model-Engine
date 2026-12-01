# Release status — 2026-11-30

**Release decision: NO-GO for production deployment or activation.**

This repository is a distribution snapshot of the current engineering implementation. It is intended for review, reproducible development, and future release hardening.

## Evidence-backed status

| Area | Evidence | Decision |
|---|---|---|
| Plugin unit/lifecycle tests | 107 passing | Pass for tested scope |
| Plugin TypeScript/build | Strict typecheck and bundle pass | Pass |
| OpenCode 2.4.2 host integration | Isolated profile; actual setup and tool transforms observed | Partial host proof |
| Serenity coordinator/gateway/service | 51 tests passing | Pass for tested local/fake-upstream scope |
| End-to-end plugin-to-gateway fencing | Not proven | Blocker |
| mTLS, certificate revocation/rotation and Credential Manager | Not proven end-to-end | Blocker |
| Direct-Strata bypass prevention | Not implemented/verified | Critical blocker |
| Provider entitlement/quota/no-overage | Not verified | Blocker |
| Comparative model benchmarks | Not completed | Blocker |
| Independent security review and rollback | Not completed | Blocker |

## Non-negotiable invariants

- Plugin remains disabled by default.
- Unknown host versions fail closed.
- Unknown provider billing/quota/privacy/health means ineligible.
- Metered billing is prohibited unless separately authorized by the owner.
- A possibly running inference retains its durable permit.
- Lease expiry alone never authorizes a second inference.
- Stale fencing tokens are rejected by the authoritative gateway.
- No direct Strata bypass may remain if global single-flight is claimed.
- No production changes without final explicit owner approval.

## Snapshot caveat

The 51-test result was run on the coordinator host using its existing JARVIS Python virtual environment. This distribution includes packaging metadata and was re-tested on a Windows development host with Python 3.12 and pytest 9.2.0: **51 passed**. The plugin was re-tested in this distribution: **107 passed**, strict TypeScript check passed, and production bundle passed. These tests do not prove production readiness.

## Required next release gates

1. Implement and test actual OpenCode 2.4.2 `session.hook("model.request")` capability propagation against a mock gateway.
2. Complete authenticated mTLS service client and server tests, including revocation.
3. Validate Windows Credential Manager retrieval using the exact intended service identity.
4. Implement OS/network isolation that denies every direct Strata path except the enforcing gateway.
5. Run multi-process and cross-machine adversarial tests, including partition, crash, replay, queue fairness, lease expiry, stale owner and malicious release.
6. Verify live provider entitlements and no-overage controls without exposing credentials.
7. Complete task-specific paired benchmarks with frozen fixtures and owner-reviewed artifacts.
8. Conduct independent security review and rollback drill.
9. Recompute release-tree hash, freeze artifacts and obtain owner approval.

Until these gates pass, do not install the service, change firewall/Strata settings, modify active OpenCode configuration, enable the plugin, or advertise the engine as production-ready.

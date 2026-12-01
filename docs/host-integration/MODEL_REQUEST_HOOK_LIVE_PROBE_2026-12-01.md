# OpenCode model.request live-probe status — 2026-12-01

## Confirmed baseline

- OpenCode Desktop-bundled CLI version: 2.4.2.
- Pinned SDK declaration exposes `ctx.session.hook("model.request", callback)`; event includes session ID, agent, provider/model identity and request kind, with mutable `baseURL` and headers.
- Plugin implementation registers the hook when available and uses a session-scoped route registry. Unit tests verify only the admitted child session is rewritten, mismatched model/provider and unsupported request kind fail closed, and capability rotation is honored.
- Plugin test suite: 123 passed, 0 failed.
- Strict TypeScript typecheck: passed.
- Production plugin bundle: passed.
- Windows relay integration: passed on Dragon1 against a local TLS mock gateway. The client certificate was imported into CurrentUser\\My without exportability; the test verified the RSA provider's non-exportable policy before proceeding. The relay completed mTLS, pinned server identity/hostname, exercised health/admit/ticket/renew/release and streaming inference, rejected unauthenticated and unsupported routes, did not forward the local bearer or Authorization header, and returned the synthetic SSE response byte-for-byte (97 bytes).
- Temporary client certificate was removed after the test; no test CA was installed into CurrentUser\\Root.
- Serenity coordinator/gateway/service tests: 55 passed, 0 failed, including four live local mTLS service tests.

## OpenCode host-hook probe: inconclusive

A separate disposable OpenCode 2.4.2 host server was launched with a temporary profile and a probe plugin that registered `model.request`. The server loaded the probe plugin, but inspection of its logs showed that it also connected to MCP servers from the original user configuration (including context7, sequential-thinking, playwright, gh_grep and excalidraw). The environment-variable profile override therefore did not provide the clean isolation boundary required for a valid host integration test.

The probe did not produce a verified model.request event reaching the mock provider. This test is **inconclusive and is not counted as a pass**. The server process was stopped. The mock provider was stopped and its test port was confirmed closed. No real provider request or billing occurred.

Do not repeat this probe with the same profile or launch method. A valid host-hook test requires a separate Windows account or VM with no inherited global OpenCode configuration, MCP servers, provider credentials or project instructions. Do not create a Windows account, change system features, or alter the active OpenCode profile without the owner's explicit approval.

## Remaining integration work

1. Obtain a genuinely isolated Windows account/VM test environment.
2. Configure only the probe plugin, one synthetic OpenAI-compatible mock provider, and the minimum OpenCode 2.4.2 runtime configuration.
3. Create a test session and trigger a real model request. Record hook telemetry and prove the mock receives the rewritten URL and a non-secret marker/header.
4. Repeat with an unrelated session/model and prove the hook leaves it untouched.
5. Replace the probe with the production plugin path: invoke `orchestrate_delegate`, acquire a mock coordinator lease, create the child, register its route, trigger the real child request, verify the gateway receives the exact lease/session/fence/capability, drain the child, then release.
6. Only after this succeeds, repeat over the real Serenity mTLS gateway and independently prove stale-fence rejection and direct-Strata bypass prevention.

## Release decision

**Baseline status: partial pass. Production release remains NO-GO.** The plugin, relay, and Serenity service components pass their current unit/local integration suites. The actual OpenCode model.request host invocation, real Serenity mTLS enrollment, global Strata bypass prevention, cross-machine adversarial behavior, provider qualification, benchmarks, independent security review and owner approval remain outstanding.

Plugin stays disabled by default. No active OpenCode configuration, JARVIS production repository, Strata service/configuration, firewall, provider account or credential was changed.
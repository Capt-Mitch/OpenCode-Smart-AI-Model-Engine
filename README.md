# OpenCode Smart AI Model Engine

**Project status: pre-release / staging implementation. Not production-ready.**

A task-aware model orchestration engine for OpenCode, paired with a Serenity-side admission coordinator and Strata gateway prototype. The goal is to choose the strongest eligible model for each task while enforcing billing, privacy, capability, reliability, and concurrency constraints.

This repository contains the complete current implementation snapshot and portable skills for later review and distribution. It is **not** a claim that all production release gates have passed.

## What is included

- `opencode-plugin/`: OpenCode Desktop 2.4.2 adapter, provider-neutral routing core, exact SDK lock, tests and built bundle.
- `serenity-engine/`: Python coordinator, inference gateway and Windows mTLS service prototype, with tests.
- `skills/`: model orchestration, provider research, subagent concurrency, and Desktop Commander bridge skills.
- `compatibility/opencode-2.2.0-archive/`: preserved historical compatibility package. The canonical candidate targets 2.4.2.
- `docs/`: architecture, host-integration evidence, gateway contract and release status.

## Current capabilities

### OpenCode plugin

- Exact OpenCode 2.4.2 compatibility gate.
- Disabled-by-default adapter; disabled setup is inert.
- Task classification and model eligibility/ranking.
- Explicit billing-class and no-metered-fallback policy.
- Data-classification and child permission narrowing.
- Native delegation interception and child-drain safeguards.
- Local cross-process lease and bounded cloud-slot prototypes.
- Benchmark evidence and policy validation gates.

### Serenity engine

- SQLite-backed single-slot admission coordinator.
- Serialized transactions, FIFO queue sequence and monotonically increasing fencing tokens.
- Capability-based lease ownership and renewal.
- Durable in-flight inference permits.
- Fail-closed behavior for expiry, clock rollback, ambiguous execution and crash recovery.
- Fixed-upstream Strata chat-completions gateway.
- Windows mTLS service prototype with explicit identity and model allowlists.

## Verification snapshot

The source snapshot was verified on 2026-11-30:

- OpenCode plugin: 107 tests passed; strict TypeScript check and production bundle passed.
- Candidate policy validator: 71 exact model-policy entries passed validation.
- Config-toggle tests: 7 passed.
- Serenity engine: 51 tests passed; re-run in this distribution snapshot with Python 3.12 and pytest 9.2.0 completed in 8.65 seconds using the coordinator-host Python environment.
- OpenCode 2.4.2 isolated-profile host integration: plugin loading, setup options, tool-transform interception, registry rebuild and cleanup were observed.

These results are bounded to the described test environments. They do not prove production readiness, live provider entitlements, model quality, end-to-end mTLS deployment, or global Strata exclusivity.

## Known release blockers

1. Prevent and independently verify every direct-Strata bypass at the OS/network boundary.
2. Complete end-to-end mTLS client/server identity validation, revocation, certificate rotation and Windows Credential Manager testing under the intended service identity.
3. Prove OpenCode child-session hook to Serenity gateway fencing end-to-end.
4. Complete cross-machine, multi-process, crash, partition, replay, fairness and malicious-release tests.
5. Verify provider health, quota, billing class, no-overage controls, data terms and exact model capabilities.
6. Benchmark each model/task with frozen fixtures and owner-reviewed evidence.
7. Complete independent security review, rollback drill and explicit owner approval.

**The service is not installed or running. The plugin is not enabled in any active OpenCode configuration. Do not deploy or activate from this repository without completing the release gates.**

## Build and test

### OpenCode plugin

Requires Bun and Node.js. Use the exact lockfile:

```powershell
cd opencode-plugin
bun install --frozen-lockfile
bun run typecheck
bun run build
node --test ./test/*.test.mjs
```

The host SDK is pinned to `@opencode/plugin@2.4.2`. Do not widen the compatibility gate without testing the exact target runtime.

### Serenity engine

Python 3.11+; runtime modules use the Python standard library. Pytest is a development dependency.

```powershell
cd serenity-engine
python -m pip install -e ".[test]"
python -m py_compile jarvis/smo/coordinator.py jarvis/smo/gateway.py jarvis/smo/service.py
python -m pytest -o addopts= -q tests/smo
```

Run tests only in a disposable development environment. Tests do not install or start the service.

## Skills

See [skills/](skills/) for portable agent instructions. Skills are guidance, not a security boundary; enforcement belongs in the plugin, coordinator, gateway and host/network controls.

## Security and responsible use

- Never commit credentials, auth stores, tokens, private certificates, local configuration, or user data.
- Never expose the OpenCode server beyond loopback.
- Never silently fall back to metered billing.
- Never treat lease expiry or a disconnected client as proof that inference stopped.
- Never bypass the coordinator to call Strata directly when single-flight enforcement is required.
- Keep the plugin disabled until readiness is proven and the owner explicitly approves activation.

## License

No license has been assigned yet. Until the repository owner selects and adds a license, standard copyright restrictions apply; do not assume permission to redistribute modified copies or use the code commercially.

## Installing the skills

The portable skills are in separate folders under `skills/`:

- `skills/smart-model-engine/SKILL.md`: consolidated model-engine operating policy.
- `skills/model-orchestration/SKILL.md`: task-aware selection and routing.
- `skills/provider-research/SKILL.md`: safe provider and quota research.
- `skills/subagent-concurrency/SKILL.md`: local/cloud concurrency and recovery rules.
- `skills/opencode-desktop-commander-bridge/SKILL.md`: how an already-authorized agent uses Desktop Commander to reach a local OpenCode installation.

Copy the selected skill directory into the agent's supported skill directory, or attach the `SKILL.md` to an AI agent. The Desktop Commander bridge does not grant remote access: each AI client needs its own authorized Desktop Commander connection.

## Continuous integration

The GitHub Actions workflow runs the Python engine tests and the OpenCode plugin typecheck/build/test suite on pushes and pull requests. CI results validate this repository's test scope; they do not replace live host, provider, mTLS, or OS-bypass verification.


**Distribution caveat:** this repository includes the complete current implementation snapshot, not a production release. The OpenCode plugin is disabled by default; the Serenity service is not installed or running. See [release status](docs/release/RELEASE_STATUS.md) before use.


## Verification update — 2026-12-01

This section supersedes the older 2026-11-30 test counts above.

- OpenCode plugin: **123 Node tests passed**; strict TypeScript check and production bundle passed.
- Serenity coordinator/gateway/service: **55 Python tests passed**, including four live local mTLS service tests.
- Windows relay: Dragon1 local mTLS mock integration passed. A non-exportable client key was read from CurrentUser\\My, the server hostname and certificate thumbprint were validated, the fixed control/inference routes were exercised, and the 97-byte synthetic SSE stream was byte-exact. Temporary test certificate removed.
- `scripts/verify-baseline.ps1`: six stages passed in one repeatable Dragon1 run (typecheck, build, Node suite, Python syntax, Serenity suite, Windows relay integration). Timestamped telemetry summary: 6 passed, 0 failed.
- Actual OpenCode 2.4.2 model.request event reaching the mock gateway remains unproven. The recent temporary-profile probe unexpectedly loaded MCPs from the original user configuration and was stopped; it is explicitly not counted as a host integration pass. See [live hook probe report](docs/host-integration/MODEL_REQUEST_HOOK_LIVE_PROBE_2026-12-01.md).

The newer results improve confidence in the local/mock baseline but do not change the release decision: **NO-GO** until real host hook execution, real Serenity certificate/service integration, direct-Strata bypass prevention, cross-machine adversarial testing, provider qualification, benchmarks, independent security review, rollback and explicit owner approval are complete.

To reproduce the six-stage Windows baseline from the repository root:

```powershell
.\\scripts\\verify-baseline.ps1
```

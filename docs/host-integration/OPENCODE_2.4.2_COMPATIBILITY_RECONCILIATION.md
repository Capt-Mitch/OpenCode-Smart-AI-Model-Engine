# OpenCode 2.4.2 Compatibility Reconciliation — 2026-11-30

## Decision

The canonical staging candidate now targets the user's actual OpenCode Desktop runtime, **2.4.2**, using the exact pinned `@opencode/plugin@2.4.2` SDK. The previous 2.2.0 candidate is preserved at `plugin-v2.2.0-compat`; it was not deleted or silently upgraded in place.

This resolves the known version/SDK mismatch at the source level. It does **not** claim that the plugin has passed a real isolated 2.4.2 host load test.

## Changes

- Promoted the previously isolated, exact-SDK 2.4.2 compatibility package to the canonical staging path `plugin/`.
- Preserved the former 2.2.0 package at `plugin-v2.2.0-compat/`.
- Canonical `package.json` and `bun.lock` pin `@opencode/plugin@2.4.2`.
- Canonical compatibility gate accepts exactly 2.4.2 and rejects all other versions.
- The 2.4.2 adapter includes child-drain protection: interruption is requested, terminal-state wait is required, and failed wait throws before lease release. The lease remains held for owner recovery.
- Updated canonical README to reflect actual target, evidence boundaries, concurrency scope and outstanding gates.

## Verification performed after promotion

- Strict TypeScript check: PASS.
- Production bundle: PASS; 59.24 KB.
- Canonical plugin tests: **107 passed, 0 failed, 0 skipped**.
- Candidate policy validator: PASS; 71 exact model-policy entries; candidate disabled; quota and overage guards remain unknown/unconfirmed.
- Config-toggle tests: **7 passed, 0 failed, 0 skipped**.
- Compatibility unit tests explicitly accept 2.4.2 and reject 2.2.0, 2.4.3, 3.0.0, and unknown versions.
- The adapter lifecycle tests use host version 2.4.2 for the enabled registration path and confirm fail-closed behavior on mismatches.

## Isolation investigation

- Confirmed the actual Desktop-bundled executable is v2.4.2.
- Confirmed OpenCode's documented server plugin lifecycle and transform semantics using current official documentation.
- Tested `OPENCODE_TEST_HOME`; it changes the reported home directory but does not redirect global config/data/cache/state paths.
- Tested `OPENCODE_CONFIG` and `OPENCODE_DISABLE_PROJECT_CONFIG`; the Windows host still reported and loaded the real global config and its MCP/plugin entries. They therefore do not provide a safe isolated profile here.
- Windows Sandbox executable was not available in PATH; checking its optional-feature state requires elevation. Hypervisor is present, but no claim is made that Sandbox is installed or available.
- No attempt was made to move, replace, shadow, or edit the live global config; no new Windows user was created; no service was restarted.
- Consequently, the real plugin load and effective tool registry remain unverified.

## Active-state integrity

- Candidate plugin option: `enabled=false`.
- Readiness remains `ready=false`, `ownerApproved=false`, `activationAllowed=false`.
- No providers, credentials, model inference, downloads, Strata service/config, or active OpenCode settings were changed.
- All prior temporary host-test ports 17442–17446 and 29999 were confirmed not listening.

## Remaining blockers

1. Genuine isolated OpenCode 2.4.2 host load and effective tool inventory proof, including registry rebuild, MCP refresh, unload/reload, and all native delegation paths.
2. coordinator host-side authoritative single-slot coordinator and inference gateway with fencing; current local lock is not machine-wide.
3. FIFO fairness, owner recovery and crash/partition adversarial tests.
4. Provider health/quota/terms/data-classification/no-paid-overage evidence.
5. Owner-reviewed task benchmarks and qualification of the local coder model.
6. Full security/privacy review and rollback drill.

**State: compatibility mismatch fixed in staging. Runtime integration and release readiness remain blocked. Candidate NOT INSTALLED, NOT ACTIVE, NOT APPROVED.**


## Superseding update — real host integration subsequently verified

The earlier conclusion that a clean 2.4.2 host load was unverified is superseded by the later isolated-host test recorded in `REAL_HOST_INTEGRATION_VERIFICATION_2026-11-30.md`. The root `plugin/index.ts` adapter correction allowed the exact candidate-style absolute path and options to load in actual OpenCode 2.4.2. Effective tool inventory and unload/cleanup were observed in the live isolated host. Remaining release blockers are unchanged.

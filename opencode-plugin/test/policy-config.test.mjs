import test from "node:test";
import assert from "node:assert/strict";
import { assertRoutingConfig, validateRoutingConfig } from "../core/policy-config.mjs";

test("empty disabled plugin options are valid", () => {
  assert.deepEqual(validateRoutingConfig({ enabled: false }), []);
});
test("valid local provider policy is accepted", () => {
  assert.deepEqual(validateRoutingConfig({
    providerPolicy: {
      strata: {
        billing: "local", execution: "local", availability: "unknown",
        allowedDataClasses: ["public", "internal"], maxConcurrent: 1,
        verifiedCapabilities: { tools: true, structuredOutput: false, streaming: true },
      },
    },
  }), []);
});
test("local billing cannot be classified as cloud", () => {
  const errors = validateRoutingConfig({ providerPolicy: { strata: { billing: "local", execution: "cloud" } } });
  assert.ok(errors.some((error) => error.message.includes("local billing requires local execution")));
});
test("secrets are forbidden in plugin options", () => {
  const errors = validateRoutingConfig({ providerPolicy: { xai: { apiKey: "never-store" } } });
  assert.ok(errors.some((error) => error.message.includes("secrets and credentials")));
});
test("available subscription quota requires an observation timestamp", () => {
  const errors = validateRoutingConfig({ providerPolicy: { xai: {
    billing: "included_subscription", execution: "cloud",
    quota: { status: "available" },
  } } });
  assert.ok(errors.some((error) => error.path.endsWith("quota.observedAt")));
});
test("provider concurrency is bounded", () => {
  const errors = validateRoutingConfig({ providerPolicy: { groq: { maxConcurrent: 1000 } } });
  assert.ok(errors.some((error) => error.path.endsWith("maxConcurrent")));
});
test("benchmark evidence must be revision-bound and reproducible", () => {
  const errors = validateRoutingConfig({ evaluations: { "xai/grok": {
    taskScores: { research: 0.9 },
    qualityEvidence: {
      status: "verified", modelRevision: "rev", sampleCount: 20,
      taskSampleCounts: { research: 20 },
      artifactSha256: "a".repeat(64), tasks: ["research"],
      evaluatedAt: "2026-11-30T12:00:00Z", suiteVersion: "smo-benchmark-v1", runId: "run-1",
    },
  } } });
  assert.deepEqual(errors, []);
});
test("unknown tasks and out-of-range scores are rejected", () => {
  const errors = validateRoutingConfig({ evaluations: { "x/model": { taskScores: { mystery: 2 } } } });
  assert.ok(errors.some((error) => error.path.endsWith("taskScores.mystery")));
});
test("invalid quota timestamps are rejected", () => {
  const errors = validateRoutingConfig({ providerPolicy: { groq: {
    billing: "free", execution: "cloud",
    quota: { status: "available", observedAt: "yesterday-ish" },
  } } });
  assert.ok(errors.some((error) => error.path.endsWith("quota.observedAt")));
});
test("assert helper fails closed with actionable path", () => {
  assert.throws(() => assertRoutingConfig({ modelPolicy: { "bad/../model": { maxConcurrent: 0 } } }), /Invalid Smart Model Orchestrator configuration/);
});

test("task data classification is owner-controlled and validated", () => {
  assert.deepEqual(validateRoutingConfig({
    defaultDataClass: "internal",
    dataClassByTask: { research: "public", coding: "internal", testing: "confidential" },
  }), []);
});
test("model-controlled task names cannot add arbitrary data-class policy", () => {
  const errors = validateRoutingConfig({ dataClassByTask: { exfiltrate: "public", coding: "world" } });
  assert.ok(errors.some((error) => error.message === "unsupported task"));
  assert.ok(errors.some((error) => error.message === "must be a recognized data class"));
});

test("included subscription requires an explicit no-paid-overage guard", () => {
  assert.deepEqual(validateRoutingConfig({
    providerPolicy: { xai: { noPaidOverageConfirmed: true } },
  }), []);
  const errors = validateRoutingConfig({
    providerPolicy: { xai: { noPaidOverageConfirmed: "yes" } },
  });
  assert.ok(errors.some((error) => error.path.endsWith("noPaidOverageConfirmed")));
});

test("paid-overage risk flags must be explicit booleans", () => {
  assert.deepEqual(validateRoutingConfig({
    providerPolicy: { groq: { paidOverageRisk: true, noPaidOverageConfirmed: false } },
  }), []);
  const errors = validateRoutingConfig({ providerPolicy: { groq: { paidOverageRisk: "maybe" } } });
  assert.ok(errors.some((error) => error.path.endsWith("paidOverageRisk")));
});

test("allowedTasks must be a non-empty unique list of supported task names", () => {
  assert.deepEqual(validateRoutingConfig({
    modelPolicy: { "strata/reasoner": { allowedTasks: ["research", "reasoning"] } },
  }), []);
  const errors = validateRoutingConfig({
    modelPolicy: { "strata/reasoner": { allowedTasks: ["research", "invented"] } },
  });
  assert.ok(errors.some((error) => error.path.endsWith("allowedTasks")));
});

test("providerPriority must be an integer from 0 to 100", () => {
  assert.deepEqual(validateRoutingConfig({ providerPolicy: { xai: { providerPriority: 0 } } }), []);
  const errors = validateRoutingConfig({ providerPolicy: { xai: { providerPriority: 101 } } });
  assert.ok(errors.some((error) => error.path.endsWith("providerPriority")));
});

test("global cloud concurrency must stay within the bounded owner policy", () => {
  assert.deepEqual(validateRoutingConfig({ globalCloudConcurrency: 4 }), []);
  const errors = validateRoutingConfig({ globalCloudConcurrency: 17 });
  assert.ok(errors.some((error) => error.path === "options.globalCloudConcurrency"));
});


test("gateway mTLS relay is disabled by default and requires a pinned Tailscale endpoint when enabled", () => {
  assert.deepEqual(validateRoutingConfig({ gatewayRelay: { enabled: false } }), []);
  assert.deepEqual(validateRoutingConfig({
    gatewayRelay: {
      enabled: true,
      upstreamBaseUrl: "https://100.64.1.2:7443",
      clientCertificateThumbprint: "a".repeat(40),
      serverCertificateThumbprint: "b".repeat(40),
      startupTimeoutMs: 15000,
    },
  }), []);
  const missing = validateRoutingConfig({ gatewayRelay: { enabled: true } });
  assert.ok(missing.some((error) => error.path.endsWith("upstreamBaseUrl")));
  assert.ok(missing.some((error) => error.path.endsWith("clientCertificateThumbprint")));
  assert.ok(missing.some((error) => error.path.endsWith("serverCertificateThumbprint")));
});

test("gateway relay rejects non-Tailscale endpoints, malformed thumbprints, and stored secrets", () => {
  const errors = validateRoutingConfig({
    gatewayRelay: {
      enabled: true,
      upstreamBaseUrl: "http://192.168.1.2:8081",
      clientCertificateThumbprint: "not-a-thumbprint",
      serverCertificateThumbprint: "b".repeat(40),
      clientCertificatePassword: "never-store",
    },
  });
  assert.ok(errors.some((error) => error.path.endsWith("upstreamBaseUrl")));
  assert.ok(errors.some((error) => error.path.endsWith("clientCertificateThumbprint")));
  assert.ok(errors.some((error) => error.message.includes("secrets and credentials")));
  assert.ok(errors.some((error) => error.message.includes("unsupported gateway relay option")));
});

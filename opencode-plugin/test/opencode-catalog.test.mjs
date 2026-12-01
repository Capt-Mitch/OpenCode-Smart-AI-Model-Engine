import test from "node:test";
import assert from "node:assert/strict";
import { fingerprintOpenCodeModel, projectOpenCodeInventory } from "../core/opencode-catalog.mjs";

function provider(id = "strata", activation = "enabled") {
  return { id, name: id.toUpperCase(), activation, package: "openai-compatible" };
}
function model(providerID = "strata", id = "qwen-coder") {
  return {
    providerID, id, modelID: "Qwen-Coder-Next", package: "@opencode/ai/providers/openai-compatible",
    name: "Qwen Coder Next", enabled: true,
    status: "active",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 128000, output: 8192 }, time: { released: 1796000000 },
  };
}
const policy = {
  strata: {
    billing: "local", execution: "local", availability: "available",
    allowedDataClasses: ["public", "internal"],
    verifiedCapabilities: { structuredOutput: true, streaming: true },
    quota: { status: "available" },
  },
};
const evaluation = (m) => ({
  taskScores: { coding: 0.9 },
  qualityEvidence: { modelRevision: fingerprintOpenCodeModel(m), status: "verified" },
});

test("projects active OpenCode models with owner policy and benchmark data", () => {
  const m = model();
  const result = projectOpenCodeInventory({
    providers: { data: [provider()] },
    models: { data: [m] },
    providerPolicy: policy,
    evaluations: { "strata/qwen-coder": evaluation(m) },
    health: { "strata/qwen-coder": { status: "healthy", reliability: 0.99 } },
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].billing, "local");
  assert.equal(result.candidates[0].execution, "local");
  assert.equal(result.candidates[0].health, "healthy");
  assert.equal(result.candidates[0].modelRevision, fingerprintOpenCodeModel(m));
  assert.deepEqual(result.candidates[0].allowedDataClasses, ["public", "internal"]);
});

test("never infers billing class from provider ID, package, or zero cost", () => {
  const m = model("xai", "grok");
  const result = projectOpenCodeInventory({
    providers: [provider("xai")], models: [m],
  });
  assert.equal(result.candidates[0].billing, undefined);
  assert.deepEqual(result.candidates[0].allowedDataClasses, []);
});

test("inactive provider disables candidate even when model is enabled", () => {
  const result = projectOpenCodeInventory({
    providers: [provider("strata", "disabled")], models: [model()], providerPolicy: policy,
  });
  assert.equal(result.candidates[0].enabled, false);
});

test("missing active provider is diagnosed and model is not selectable", () => {
  const result = projectOpenCodeInventory({ providers: [], models: [model()] });
  assert.equal(result.candidates.length, 0);
  assert.equal(result.diagnostics[0].reason, "model provider missing from active provider inventory");
});

test("duplicate provider/model identities are diagnosed instead of silently shadowed", () => {
  const m = model();
  const result = projectOpenCodeInventory({
    providers: [provider()], models: [m, m], providerPolicy: policy,
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.diagnostics[0].reason, "duplicate model identity in OpenCode inventory");
});

test("model fingerprint changes when catalogue revision or capabilities change", () => {
  const first = model();
  const second = { ...first, limit: { ...first.limit, context: 256000 } };
  assert.notEqual(fingerprintOpenCodeModel(first), fingerprintOpenCodeModel(second));
});

test("unknown availability and health remain unknown rather than optimistic", () => {
  const result = projectOpenCodeInventory({
    providers: [provider()], models: [model()], providerPolicy: {
      strata: { ...policy.strata, availability: undefined },
    },
  });
  assert.equal(result.candidates[0].availability, "unknown");
  assert.equal(result.candidates[0].health, "unknown");
});

test("model-specific policy overlays provider defaults without erasing them", () => {
  const m = model();
  const result = projectOpenCodeInventory({
    providers: [provider()],
    models: [m],
    providerPolicy: policy,
    modelPolicy: { "strata/qwen-coder": { maxConcurrent: 1 } },
    evaluations: { "strata/qwen-coder": evaluation(m) },
    health: { "strata/qwen-coder": { status: "healthy" } },
  });
  assert.equal(result.candidates[0].billing, "local");
  assert.equal(result.candidates[0].execution, "local");
  assert.equal(result.candidates[0].availability, "available");
});

test("provider defaults merge with model policy and provider-level quota snapshots", () => {
  const m = model("opencode-go", "gpt-6-luna");
  const result = projectOpenCodeInventory({
    providers: [provider("opencode-go")],
    models: [m],
    providerPolicy: {
      "opencode-go": {
        billing: "included_subscription",
        execution: "cloud",
        availability: "available",
        allowedDataClasses: ["public"],
        paidOverageRisk: true,
        noPaidOverageConfirmed: false,
        providerPriority: 1,
        maxConcurrent: 1,
      },
    },
    modelPolicy: {
      "opencode-go/gpt-6-luna": { allowedDataClasses: ["public", "internal"] },
    },
    quotas: {
      "opencode-go": { status: "available", observedAt: "2026-11-30T12:00:00.000Z" },
    },
  });
  const candidate = result.candidates[0];
  assert.equal(candidate.billing, "included_subscription");
  assert.equal(candidate.paidOverageRisk, true);
  assert.equal(candidate.noPaidOverageConfirmed, false);
  assert.equal(candidate.providerPriority, 1);
  assert.equal(candidate.maxConcurrent, 1);
  assert.deepEqual(candidate.allowedDataClasses, ["public", "internal"]);
  assert.equal(candidate.quota.status, "available");
});

import test from "node:test";
import assert from "node:assert/strict";
import { rankModels, selectModel, BILLING as B } from "../core/selector.mjs";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const DIGEST = "a".repeat(64);

function m(id, overrides = {}) {
  const modelRevision = "revision-1";
  return {
    id,
    provider: id.split("/")[0],
    enabled: true,
    availability: "available",
    health: "healthy",
    billing: B.FREE,
    noPaidOverageConfirmed: false,
    paidOverageRisk: false,
    execution: "cloud",
    modelRevision,
    qualityEvidence: {
      status: "verified",
      suiteVersion: "smo-benchmark-v1",
      runId: "run-" + id,
      modelRevision,
      sampleCount: 24,
      taskSampleCounts: { research: 24, architecture: 24, review: 24, reasoning: 24, coding: 24, debugging: 24, testing: 24, routine: 24 },
      artifactSha256: DIGEST,
      tasks: ["research", "architecture", "review", "reasoning", "coding", "debugging", "testing", "routine"],
      evaluatedAt: new Date(NOW - 1000).toISOString(),
    },
    allowedDataClasses: ["public"],
    taskScores: {
      research: 0.8, architecture: 0.8, review: 0.8, reasoning: 0.8,
      coding: 0.8, debugging: 0.8, testing: 0.8, routine: 0.8,
    },
    reliability: 0.9,
    toolReliability: 0.9,
    latencyMs: 1000,
    quota: { status: "available", observedAt: new Date(NOW - 1000).toISOString(), remainingTokens: 50_000, dailyTokenLimit: 100_000 },
    capabilities: {
      tools: true, structuredOutput: true, streaming: true,
      contextTokens: 128_000, outputTokens: 16_000,
    },
    ...overrides,
  };
}
const opts = (task, candidates, more = {}) => ({ task, candidates, now: NOW, ...more });

test("research prefers eligible included subscription before free quality", () => {
  const free = m("google/free", { taskScores: { research: 0.99 } });
  const paid = m("xai/grok", {
    billing: B.SUBSCRIPTION,
    noPaidOverageConfirmed: true,
    quota: { status: "available", observedAt: new Date(NOW - 1000).toISOString() },
    taskScores: { research: 0.7 },
  });
  assert.equal(selectModel(opts("research", [free, paid])).id, "xai/grok");
});

test("research selects strongest free model when no included subscription is eligible", () => {
  assert.equal(selectModel(opts("research", [
    m("groq/a", { taskScores: { research: 0.7 } }),
    m("router/b", { taskScores: { research: 0.93 } }),
  ])).id, "router/b");
});

test("coding prefers qualified local coder model", () => {
  const cloud = m("groq/code", { taskScores: { coding: 0.99 } });
  const local = m("strata/coder", {
    billing: B.LOCAL, execution: "local",
    taskScores: { coding: 0.72 },
  });
  assert.equal(selectModel(opts("coding", [cloud, local])).id, "strata/coder");
});

test("metered excluded unless explicitly authorized", () => {
  const candidate = m("xai/api", { billing: B.METERED });
  assert.equal(selectModel(opts("research", [candidate])), null);
  assert.equal(selectModel(opts("research", [candidate], { allowMetered: true })).id, "xai/api");
});

test("subscription quota unknown is excluded", () => {
  assert.equal(selectModel(opts("research", [
    m("grok", { billing: B.SUBSCRIPTION, quota: { status: "unknown" } }),
  ])), null);
});

test("data-class gate excludes public-only provider for confidential data", () => {
  assert.equal(selectModel(opts("research", [m("google/free")], { dataClass: "confidential" })), null);
});

test("tool-less model excluded for coding", () => {
  assert.equal(selectModel(opts("coding", [
    m("no-tools", { capabilities: { tools: false } }),
  ])), null);
});

test("context and output constraints are enforced", () => {
  const result = rankModels(opts("research", [
    m("small", { capabilities: { tools: true, contextTokens: 4096, outputTokens: 1000 } }),
  ], { requiredContextTokens: 8192, requiredOutputTokens: 2000 }));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("insufficient context window"));
});

test("exhausted free quota is excluded", () => {
  assert.equal(selectModel(opts("research", [
    m("empty", { quota: { status: "exhausted", observedAt: new Date(NOW - 1000).toISOString() } }),
  ])), null);
});

test("unknown free quota is warned, not assumed unlimited", () => {
  const selected = selectModel(opts("research", [
    m("unknown", { quota: { status: "unknown" } }),
  ]));
  assert.ok(selected.warnings.length);
});

test("tie-break is deterministic", () => {
  assert.equal(selectModel(opts("research", [m("zeta/m"), m("alpha/m")])).id, "alpha/m");
});

test("unknown task fails closed", () => {
  assert.throws(() => selectModel(opts("unknown", [])), /Unsupported task/);
});

test("model without verified benchmark evidence is ineligible", () => {
  const candidate = m("unbenchmarked");
  delete candidate.qualityEvidence;
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("verified benchmark evidence missing"));
});

test("benchmark evidence is bound to exact model revision", () => {
  const candidate = m("changed-model", { modelRevision: "revision-2" });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("benchmark does not match model revision"));
});

test("stale benchmark evidence is rejected", () => {
  const candidate = m("stale", {
    qualityEvidence: {
      ...m("template").qualityEvidence,
      evaluatedAt: new Date(NOW - 91 * 24 * 60 * 60 * 1000).toISOString(),
    },
  });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("benchmark evidence is stale"));
});

test("benchmark artifact digest and minimum sample count are required", () => {
  const candidate = m("weak-evidence", {
    qualityEvidence: {
      ...m("template").qualityEvidence,
      sampleCount: 2,
      artifactSha256: "not-a-digest",
    },
  });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("insufficient benchmark sample count"));
  assert.ok(result.rejected[0].reasons.includes("benchmark artifact digest missing"));
});

test("benchmark must include the requested task", () => {
  const candidate = m("wrong-task", {
    qualityEvidence: { ...m("template").qualityEvidence, tasks: ["coding"] },
  });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("benchmark does not cover requested task"));
});

test("out-of-range quality scores are rejected", () => {
  const candidate = m("invalid-score", { taskScores: { research: 4.2 } });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("task score is missing or outside 0..1"));
});

test("future-dated benchmark evidence is rejected", () => {
  const candidate = m("future", {
    qualityEvidence: {
      ...m("template").qualityEvidence,
      evaluatedAt: new Date(NOW + 60 * 60 * 1000).toISOString(),
    },
  });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("benchmark timestamp is in the future"));
});

test("subscription preference cannot override unverified entitlement", () => {
  const grok = m("xai/grok", {
    billing: B.SUBSCRIPTION,
    quota: { status: "unknown" },
    taskScores: { research: 0.99 },
  });
  const free = m("google/free", { taskScores: { research: 0.75 } });
  assert.equal(selectModel(opts("research", [grok, free])).id, "google/free");
});

test("task quality dominates secondary performance signals", () => {
  const stronger = m("strong-quality", {
    taskScores: { research: 0.91 },
    latencyMs: 8000, reliability: 0.7,
  });
  const faster = m("fast-but-weaker", {
    taskScores: { research: 0.78 },
    latencyMs: 50, reliability: 1,
  });
  assert.equal(selectModel(opts("research", [faster, stronger])).id, "strong-quality");
});

test("subscription quota with no observation timestamp is ineligible", () => {
  const candidate = m("stale-grok", { billing: B.SUBSCRIPTION, quota: { status: "available" } });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("subscription entitlement/quota is not confirmed by a fresh observation"));
});

test("stale subscription quota is ineligible", () => {
  const candidate = m("stale-grok", {
    billing: B.SUBSCRIPTION,
    quota: { status: "available", observedAt: new Date(NOW - 16 * 60 * 1000).toISOString() },
  });
  assert.equal(selectModel(opts("research", [candidate])), null);
});

test("stale free quota is warned and not used as a ranking advantage", () => {
  const candidate = m("stale-free", {
    quota: { status: "available", observedAt: new Date(NOW - 16 * 60 * 1000).toISOString(), remainingTokens: 100000, dailyTokenLimit: 100000 },
  });
  const selected = selectModel(opts("research", [candidate]));
  assert.ok(selected.warnings.some((warning) => warning.includes("stale")));
});
test("below-threshold quality evidence is rejected even when the model is available", () => {
  const candidate = m("low-quality", { taskScores: { research: 0.5 } });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("task quality below minimum threshold"));
});

test("R&D reasoning prefers included subscription, then free, then local", () => {
  const local = m("strata/reasoner", { billing: B.LOCAL, execution: "local" });
  const free = m("groq/reasoner");
  const subscription = m("xai/grok", { billing: B.SUBSCRIPTION, noPaidOverageConfirmed: true, quota: {
    status: "available", observedAt: new Date(NOW - 1000).toISOString(),
  } });
  assert.equal(selectModel(opts("reasoning", [local, free, subscription])).id, "xai/grok");
});

test("subscription model is blocked unless no-paid-overage guard is owner-confirmed", () => {
  const candidate = m("grok", {
    billing: B.SUBSCRIPTION,
    quota: { status: "available", observedAt: new Date(NOW - 1000).toISOString() },
  });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("subscription overage protection is not owner-confirmed"));
});
test("benchmark must contain at least 12 samples for each task it claims to cover", () => {
  const candidate = m("weak-task-samples", {
    qualityEvidence: {
      ...m("template").qualityEvidence,
      taskSampleCounts: { research: 3 },
    },
  });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("insufficient benchmark samples for requested task"));
});
test("free provider with possible paid overage is blocked without owner guard", () => {
  const candidate = m("groq/qwen", { paidOverageRisk: true });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("free-tier provider may fall through to paid billing; no-spend guard is not owner-confirmed"));
});

test("free provider with paid-overage risk is eligible only after owner guard", () => {
  const candidate = m("groq/qwen", { paidOverageRisk: true, noPaidOverageConfirmed: true });
  const result = rankModels(opts("research", [candidate]));
  assert.equal(result.selected?.id, "groq/qwen");
});
test("model task allowlist prevents the reasoning model from being used for coding", () => {
  const reasoner = m("strata/reasoner", {
    billing: B.LOCAL,
    execution: "local",
    allowedTasks: ["research", "architecture", "review", "reasoning", "routine"],
  });
  const result = rankModels(opts("coding", [reasoner]));
  assert.equal(result.selected, null);
  assert.ok(result.rejected[0].reasons.includes("model is not approved for this task class"));
});

test("owner provider priority prefers direct xAI over OpenCode Go within paid tier", () => {
  const direct = m("xai/grok", {
    billing: B.SUBSCRIPTION, noPaidOverageConfirmed: true, providerPriority: 0,
    quota: { status: "available", observedAt: new Date(NOW).toISOString() },
    qualityEvidence: { ...m("template").qualityEvidence, taskScores: { research: 0.80 } },
  });
  const go = m("opencode-go/gpt-6-luna", {
    billing: B.SUBSCRIPTION, noPaidOverageConfirmed: true, providerPriority: 1,
    quota: { status: "available", observedAt: new Date(NOW).toISOString() },
    qualityEvidence: { ...m("template").qualityEvidence, taskScores: { research: 0.99 } },
  });
  const result = rankModels(opts("research", [go, direct]));
  assert.equal(result.selected?.id, "xai/grok");
});

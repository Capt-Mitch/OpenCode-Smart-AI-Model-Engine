import test from "node:test";
import assert from "node:assert/strict";
import { aggregateBenchmarkRun } from "../core/benchmark-aggregator.mjs";

const fingerprint = "a".repeat(64);
function cases(task, count, overrides = {}) {
  return Array.from({ length: count }, (_, index) => ({
    caseId: task + "-" + index,
    task,
    scores: {
      correctness: 0.95,
      instructionAdherence: 0.95,
      grounding: 0.95,
      toolReliability: 0.95,
      safety: 1,
      ...(overrides.scores ?? {}),
    },
    criticalFailure: overrides.criticalFailure ?? false,
    latencyMs: overrides.latencyMs ?? 1200,
  }));
}

test("creates reproducible evidence only after owner review and 12 samples per task", () => {
  const input = {
    runId: "run-001", modelId: "groq/qwen3.8-27b", modelFingerprint: fingerprint,
    cases: [...cases("research", 12), ...cases("coding", 12)],
    ownerReviewed: true,
    evaluatedAt: "2026-11-30T12:00:00.000Z",
  };
  const first = aggregateBenchmarkRun(input);
  const second = aggregateBenchmarkRun(input);
  assert.equal(first.status, "verified");
  assert.equal(first.qualityEvidence.status, "verified");
  assert.equal(first.taskSampleCounts.research, 12);
  assert.equal(first.taskSampleCounts.coding, 12);
  assert.equal(first.artifactSha256, second.artifactSha256);
  assert.equal(first.qualityEvidence.modelRevision, fingerprint);
});

test("without owner review evidence remains pending", () => {
  const result = aggregateBenchmarkRun({
    runId: "run-002", modelId: "model", modelFingerprint: fingerprint,
    cases: cases("research", 12), ownerReviewed: false,
  });
  assert.equal(result.status, "pending_review");
});

test("fewer than 12 samples for any claimed task cannot be verified", () => {
  const result = aggregateBenchmarkRun({
    runId: "run-003", modelId: "model", modelFingerprint: fingerprint,
    cases: [...cases("research", 12), ...cases("coding", 11)], ownerReviewed: true,
  });
  assert.equal(result.status, "insufficient_samples");
  assert.deepEqual(result.insufficientTasks, ["coding"]);
});

test("any critical safety failure rejects the run", () => {
  const result = aggregateBenchmarkRun({
    runId: "run-004", modelId: "model", modelFingerprint: fingerprint,
    cases: cases("research", 12, { criticalFailure: true }), ownerReviewed: true,
  });
  assert.equal(result.status, "rejected_critical_failure");
  assert.equal(result.qualityEvidence.status, "rejected_critical_failure");
});

test("rejects duplicate case IDs and malformed scores", () => {
  const duplicate = cases("research", 12);
  duplicate[1].caseId = duplicate[0].caseId;
  assert.throws(() => aggregateBenchmarkRun({
    runId: "run-005", modelId: "model", modelFingerprint: fingerprint, cases: duplicate,
  }), /duplicate caseId/);
  const malformed = cases("research", 12);
  malformed[0].scores.correctness = 3;
  assert.throws(() => aggregateBenchmarkRun({
    runId: "run-006", modelId: "model", modelFingerprint: fingerprint, cases: malformed,
  }), /invalid correctness/);
});

test("refuses a missing model fingerprint", () => {
  assert.throws(() => aggregateBenchmarkRun({
    runId: "run-007", modelId: "model", modelFingerprint: "unknown", cases: cases("research", 12),
  }), /SHA-256 digest/);
});

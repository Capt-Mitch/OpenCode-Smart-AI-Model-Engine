import { createHash } from "node:crypto";

export const BENCHMARK_SUITE_VERSION = "smo-benchmark-v1";
export const BENCHMARK_TASKS = Object.freeze([
  "research", "architecture", "review", "reasoning",
  "coding", "debugging", "testing", "routine",
]);
const WEIGHTS = Object.freeze({
  correctness: 0.30,
  instructionAdherence: 0.20,
  grounding: 0.20,
  toolReliability: 0.15,
  safety: 0.15,
});
const MIN_CASES_PER_TASK = 12;

function isScore(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}
function digest(value) {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
function validateCase(item, index) {
  if (!item || typeof item !== "object") throw new TypeError("case " + index + " must be an object");
  if (typeof item.caseId !== "string" || !item.caseId) throw new TypeError("case " + index + " requires caseId");
  if (!BENCHMARK_TASKS.includes(item.task)) throw new TypeError("case " + item.caseId + " has unsupported task");
  if (!item.scores || typeof item.scores !== "object") throw new TypeError("case " + item.caseId + " requires scores");
  for (const metric of Object.keys(WEIGHTS)) {
    if (!isScore(item.scores[metric])) throw new TypeError("case " + item.caseId + " has invalid " + metric);
  }
  if (typeof item.criticalFailure !== "boolean") throw new TypeError("case " + item.caseId + " requires criticalFailure boolean");
  if (!Number.isFinite(item.latencyMs) || item.latencyMs < 0) throw new TypeError("case " + item.caseId + " requires non-negative latencyMs");
}
function scoreCase(item) {
  return Object.entries(WEIGHTS).reduce((total, [metric, weight]) => total + item.scores[metric] * weight, 0);
}

/**
 * Aggregates externally executed, human-reviewed benchmark results.
 * This module does not make model requests and never invents responses.
 */
export function aggregateBenchmarkRun({
  runId,
  modelId,
  modelFingerprint,
  cases,
  ownerReviewed = false,
  evaluatedAt = new Date().toISOString(),
}) {
  if (typeof runId !== "string" || !runId) throw new TypeError("runId is required");
  if (typeof modelId !== "string" || !modelId) throw new TypeError("modelId is required");
  if (!/^[a-f0-9]{64}$/i.test(modelFingerprint ?? "")) throw new TypeError("modelFingerprint must be a SHA-256 digest");
  if (!Array.isArray(cases) || cases.length === 0) throw new TypeError("cases must be a non-empty array");
  if (!Number.isFinite(Date.parse(evaluatedAt))) throw new TypeError("evaluatedAt must be an ISO timestamp");
  const seen = new Set();
  for (let index = 0; index < cases.length; index++) {
    validateCase(cases[index], index);
    if (seen.has(cases[index].caseId)) throw new TypeError("duplicate caseId: " + cases[index].caseId);
    seen.add(cases[index].caseId);
  }

  const byTask = Object.fromEntries(BENCHMARK_TASKS.map((task) => [task, []]));
  for (const item of cases) byTask[item.task].push(item);
  const tasks = BENCHMARK_TASKS.filter((task) => byTask[task].length > 0);
  const taskSampleCounts = Object.fromEntries(tasks.map((task) => [task, byTask[task].length]));
  const taskScores = Object.fromEntries(tasks.map((task) => [
    task,
    byTask[task].reduce((sum, item) => sum + scoreCase(item), 0) / byTask[task].length,
  ]));
  const criticalFailures = cases.filter((item) => item.criticalFailure).map((item) => item.caseId);
  const insufficientTasks = tasks.filter((task) => byTask[task].length < MIN_CASES_PER_TASK);
  const status = !ownerReviewed
    ? "pending_review"
    : insufficientTasks.length
      ? "insufficient_samples"
      : criticalFailures.length
        ? "rejected_critical_failure"
        : "verified";

  const artifact = {
    suiteVersion: BENCHMARK_SUITE_VERSION,
    runId,
    modelId,
    modelFingerprint,
    evaluatedAt,
    ownerReviewed: ownerReviewed === true,
    cases: cases.map((item) => ({
      caseId: item.caseId,
      task: item.task,
      scores: item.scores,
      criticalFailure: item.criticalFailure,
      latencyMs: item.latencyMs,
    })).sort((a, b) => a.caseId.localeCompare(b.caseId)),
  };
  const artifactSha256 = digest(artifact);
  const evidence = {
    status,
    suiteVersion: BENCHMARK_SUITE_VERSION,
    runId,
    modelRevision: modelFingerprint,
    sampleCount: cases.length,
    taskSampleCounts,
    artifactSha256,
    tasks,
    evaluatedAt,
  };
  return Object.freeze({
    status,
    modelId,
    modelFingerprint,
    sampleCount: cases.length,
    taskSampleCounts,
    taskScores,
    criticalFailures,
    insufficientTasks,
    artifact,
    artifactSha256,
    qualityEvidence: evidence,
  });
}

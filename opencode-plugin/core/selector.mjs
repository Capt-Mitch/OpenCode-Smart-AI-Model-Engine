/**
 * Side-effect-free model eligibility/ranking core.
 *
 * No network, filesystem, credentials, OpenCode imports, or activation side
 * effects. A candidate is not trusted merely because it is online or lists a
 * capability: task quality must have fresh, version-bound benchmark evidence.
 */
export const BILLING = Object.freeze({
  SUBSCRIPTION: "included_subscription",
  FREE: "free",
  LOCAL: "local",
  METERED: "metered",
});
export const TASKS = Object.freeze({
  research: { tiers: [BILLING.SUBSCRIPTION, BILLING.FREE, BILLING.LOCAL], min: 0.62, tools: true },
  architecture: { tiers: [BILLING.SUBSCRIPTION, BILLING.FREE, BILLING.LOCAL], min: 0.68, tools: true },
  review: { tiers: [BILLING.SUBSCRIPTION, BILLING.FREE, BILLING.LOCAL], min: 0.65, tools: true },
  reasoning: { tiers: [BILLING.SUBSCRIPTION, BILLING.FREE, BILLING.LOCAL], min: 0.62, tools: false },
  coding: { tiers: [BILLING.LOCAL, BILLING.FREE, BILLING.SUBSCRIPTION], min: 0.62, tools: true },
  debugging: { tiers: [BILLING.LOCAL, BILLING.FREE, BILLING.SUBSCRIPTION], min: 0.62, tools: true },
  testing: { tiers: [BILLING.LOCAL, BILLING.FREE, BILLING.SUBSCRIPTION], min: 0.60, tools: true },
  routine: { tiers: [BILLING.LOCAL, BILLING.FREE, BILLING.SUBSCRIPTION], min: 0.55, tools: false },
});

const DATA = new Set(["public", "internal", "confidential", "secret"]);
const VALID_BILLING = new Set(Object.values(BILLING));
const EVIDENCE_SUITE = "smo-benchmark-v1";
const MIN_EVIDENCE_SAMPLES = 12;
const MAX_QUOTA_AGE_MS = 15 * 60 * 1000;
const DEFAULT_EVIDENCE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const num = (value, fallback = 0) => Number.isFinite(value) ? value : fallback;

function validateEvidence(candidate, task, now, maxAgeMs) {
  const evidence = candidate.qualityEvidence;
  const reasons = [];
  if (!evidence || evidence.status !== "verified") reasons.push("verified benchmark evidence missing");
  if (evidence?.suiteVersion !== EVIDENCE_SUITE) reasons.push("unsupported benchmark suite");
  if (typeof evidence?.runId !== "string" || !evidence.runId) reasons.push("benchmark run ID missing");
  if (typeof evidence?.modelRevision !== "string" || !evidence.modelRevision ||
      evidence.modelRevision !== candidate.modelRevision) reasons.push("benchmark does not match model revision");
  const taskSamples = evidence?.taskSampleCounts?.[task];
  if (!Number.isSafeInteger(taskSamples) || taskSamples < MIN_EVIDENCE_SAMPLES)
    reasons.push("insufficient benchmark samples for requested task");
  if (!Number.isSafeInteger(evidence?.sampleCount) || evidence.sampleCount < MIN_EVIDENCE_SAMPLES)
    reasons.push("insufficient benchmark sample count");
  if (!/^[a-f0-9]{64}$/i.test(evidence?.artifactSha256 ?? "")) reasons.push("benchmark artifact digest missing");
  if (!Array.isArray(evidence?.tasks) || !evidence.tasks.includes(task))
    reasons.push("benchmark does not cover requested task");
  const evaluatedAt = Date.parse(evidence?.evaluatedAt ?? "");
  if (!Number.isFinite(evaluatedAt)) reasons.push("benchmark timestamp missing or invalid");
  else if (evaluatedAt > now + 5 * 60 * 1000) reasons.push("benchmark timestamp is in the future");
  else if (now - evaluatedAt > maxAgeMs) reasons.push("benchmark evidence is stale");
  const score = candidate.taskScores?.[task];
  if (!Number.isFinite(score) || score < 0 || score > 1) reasons.push("task score is missing or outside 0..1");
  return { ok: reasons.length === 0, reasons, taskScore: num(score) };
}

function evaluate(candidate, request, policy, allowMetered, now, maxAgeMs) {
  const reasons = [];
  if (!candidate || typeof candidate !== "object") return { ok: false, reasons: ["invalid candidate"] };
  if (candidate.enabled !== true) reasons.push("not enabled");
  if (candidate.availability !== "available") reasons.push("not confirmed available");
  if (candidate.health !== "healthy") reasons.push("health not confirmed healthy");
  if (!VALID_BILLING.has(candidate.billing)) reasons.push("unknown billing class");
  if (candidate.billing === BILLING.METERED && !allowMetered) reasons.push("metered billing is not authorized");
  const quotaObservedAt = Date.parse(candidate.quota?.observedAt ?? "");
  const quotaFresh = Number.isFinite(quotaObservedAt) &&
    quotaObservedAt <= now + 5 * 60 * 1000 &&
    now - quotaObservedAt <= MAX_QUOTA_AGE_MS;
  if (candidate.billing === BILLING.FREE && candidate.paidOverageRisk === true && candidate.noPaidOverageConfirmed !== true)
    reasons.push("free-tier provider may fall through to paid billing; no-spend guard is not owner-confirmed");
  if (candidate.billing === BILLING.SUBSCRIPTION && candidate.noPaidOverageConfirmed !== true)
    reasons.push("subscription overage protection is not owner-confirmed");
  if (candidate.billing === BILLING.SUBSCRIPTION &&
      (candidate.quota?.status !== "available" || !quotaFresh))
    reasons.push("subscription entitlement/quota is not confirmed by a fresh observation");
  if (candidate.billing === BILLING.FREE && candidate.quota?.status === "exhausted" && quotaFresh)
    reasons.push("free-tier quota exhausted");
  if (Array.isArray(candidate.allowedTasks) && !candidate.allowedTasks.includes(request.task))
    reasons.push("model is not approved for this task class");
  if (candidate.billing === BILLING.LOCAL && candidate.execution !== "local")
    reasons.push("local billing requires local execution");
  if (candidate.billing !== BILLING.LOCAL && candidate.execution === "local")
    reasons.push("local execution requires local billing classification");

  const dataClass = request.dataClass ?? "public";
  if (!DATA.has(dataClass)) reasons.push("unknown data classification");
  if (!(candidate.allowedDataClasses ?? []).includes(dataClass))
    reasons.push(`provider not approved for ${dataClass} data`);

  const evidence = validateEvidence(candidate, request.task, now, maxAgeMs);
  reasons.push(...evidence.reasons);
  if (evidence.ok && evidence.taskScore < policy.min) reasons.push("task quality below minimum threshold");

  const capabilities = candidate.capabilities ?? {};
  if ((request.requiresTools ?? policy.tools) && capabilities.tools !== true)
    reasons.push("tool calling not verified");
  if (request.requiresStructuredOutput && capabilities.structuredOutput !== true)
    reasons.push("structured output not verified");
  if (request.requiresStreaming && capabilities.streaming !== true)
    reasons.push("streaming not verified");
  if (num(request.requiredContextTokens) > num(capabilities.contextTokens))
    reasons.push("insufficient context window");
  if (num(request.requiredOutputTokens) > num(capabilities.outputTokens))
    reasons.push("insufficient output-token limit");
  return { ok: reasons.length === 0, reasons, taskScore: evidence.taskScore, quotaFresh };
}

function score(candidate, taskScore, request, quotaFresh) {
  const capabilities = candidate.capabilities ?? {};
  const neededContext = num(request.requiredContextTokens);
  const context = neededContext === 0 ? 1 : Math.min(1, num(capabilities.contextTokens) / neededContext);
  const reliability = Math.max(0, Math.min(1, num(candidate.reliability, 0.5)));
  const toolReliability = request.requiresTools
    ? Math.max(0, Math.min(1, num(candidate.toolReliability, 0.5)))
    : 0.5;
  const latency = 1 / (1 + Math.max(0, num(candidate.latencyMs, 10_000)) / 5_000);
  let quota = 0.5;
  if (quotaFresh && Number.isFinite(candidate.quota?.remainingTokens) &&
      Number.isFinite(candidate.quota?.dailyTokenLimit) && candidate.quota.dailyTokenLimit > 0) {
    quota = Math.max(0, Math.min(1, candidate.quota.remainingTokens / candidate.quota.dailyTokenLimit));
  }
  // Quality dominates. Other terms break ties between models already proven
  // above the task-specific quality threshold; they cannot rescue poor models.
  return Number((taskScore * 0.70 + toolReliability * 0.10 + context * 0.07 +
    reliability * 0.07 + latency * 0.03 + quota * 0.03).toFixed(6));
}

/**
 * @param {{ task: keyof typeof TASKS, candidates: readonly any[], dataClass?: string, requiredContextTokens?: number, requiredOutputTokens?: number, requiresTools?: boolean, requiresStructuredOutput?: boolean, requiresStreaming?: boolean, allowMetered?: boolean, policyOverrides?: Record<string, any>, now?: number, maxEvidenceAgeMs?: number }} options
 */
export function rankModels({
  task,
  candidates,
  dataClass = "public",
  requiredContextTokens = 0,
  requiredOutputTokens = 0,
  requiresTools,
  requiresStructuredOutput = false,
  requiresStreaming = false,
  allowMetered = false,
  policyOverrides = {},
  now = Date.now(),
  maxEvidenceAgeMs = DEFAULT_EVIDENCE_MAX_AGE_MS,
} = {}) {
  const base = TASKS[task];
  if (!base) throw new TypeError(`Unsupported task type: ${String(task)}`);
  if (!Array.isArray(candidates)) throw new TypeError("candidates must be an array");
  if (!Number.isFinite(now) || !Number.isFinite(maxEvidenceAgeMs) || maxEvidenceAgeMs < 0)
    throw new TypeError("invalid evidence clock/policy");

  const tiers = [...(policyOverrides.tiers ?? base.tiers)];
  if (allowMetered && !tiers.includes(BILLING.METERED)) {
    const freeIndex = tiers.indexOf(BILLING.FREE);
    tiers.splice(freeIndex < 0 ? tiers.length : freeIndex, 0, BILLING.METERED);
  }
  const policy = { ...base, ...policyOverrides, tiers };
  const request = {
    task, dataClass, requiredContextTokens, requiredOutputTokens,
    requiresTools: requiresTools ?? policy.tools, requiresStructuredOutput, requiresStreaming,
  };
  const eligible = [];
  const rejected = [];

  for (const candidate of candidates) {
    const verdict = evaluate(candidate, request, policy, allowMetered, now, maxEvidenceAgeMs);
    if (!verdict.ok) {
      rejected.push({ id: candidate?.id ?? "(invalid)", reasons: verdict.reasons });
      continue;
    }
    const tier = policy.tiers.indexOf(candidate.billing);
    if (tier < 0) {
      rejected.push({ id: candidate.id, reasons: ["billing tier not allowed for task"] });
      continue;
    }
    eligible.push({
      candidate, tier, providerPriority: candidate.providerPriority ?? 100, taskScore: verdict.taskScore,
      score: score(candidate, verdict.taskScore, request, verdict.quotaFresh),
      quotaFresh: verdict.quotaFresh,
    });
  }

  eligible.sort((left, right) =>
    left.tier - right.tier ||
    left.providerPriority - right.providerPriority ||
    right.score - left.score ||
    String(left.candidate.id).localeCompare(String(right.candidate.id)),
  );
  const ranked = eligible.map((item, index) => ({
    rank: index + 1,
    id: item.candidate.id,
    provider: item.candidate.provider,
    billing: item.candidate.billing,
    providerPriority: item.providerPriority,
    score: item.score,
    taskScore: item.taskScore,
    reason: `Eligible ${item.candidate.billing} model; task-fit ${item.taskScore.toFixed(2)}; tier priority ${item.tier + 1}.`,
    warnings: item.candidate.billing === BILLING.FREE && (!item.quotaFresh || item.candidate.quota?.status === "unknown")
      ? ["free quota unknown or stale; remaining capacity is not guaranteed"]
      : [],
  }));
  return {
    selected: ranked[0] ?? null,
    ranked,
    rejected,
    policy: { task, tiers: [...policy.tiers], minQuality: policy.min },
  };
}

export function selectModel(options) {
  return rankModels(options).selected;
}

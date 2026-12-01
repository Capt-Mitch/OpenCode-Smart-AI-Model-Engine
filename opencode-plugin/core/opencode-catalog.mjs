import { createHash } from "node:crypto";

function records(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.data)) return value.data;
  return [];
}

/**
 * Stable fingerprint for the model identity/capability envelope OpenCode
 * exposes. It is not a cryptographic fingerprint of remote model weights;
 * it detects catalogue/revision/capability changes and forces re-evaluation.
 */
export function fingerprintOpenCodeModel(model) {
  if (!model || typeof model !== "object" ||
      typeof model.providerID !== "string" || typeof model.id !== "string") {
    throw new TypeError("OpenCode model must have providerID and id");
  }
  const identity = {
    providerID: model.providerID,
    id: model.id,
    modelID: model.modelID ?? model.id,
    package: model.package ?? null,
    released: model.time?.released ?? null,
    status: model.status ?? null,
    context: model.limit?.context ?? null,
    output: model.limit?.output ?? null,
    capabilities: {
      tools: model.capabilities?.tools ?? null,
      input: [...(model.capabilities?.input ?? [])].sort(),
      output: [...(model.capabilities?.output ?? [])].sort(),
    },
  };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

/**
 * Joins OpenCode's live provider/model catalogue with owner-controlled
 * billing/data policy and plugin-owned benchmark/health/quota records.
 * It never infers subscription billing from provider names or model pricing.
 */
/**
 * @param {{ providers: unknown, models: unknown, providerPolicy?: Record<string, Record<string, any>>, modelPolicy?: Record<string, Record<string, any>>, evaluations?: Record<string, any>, health?: Record<string, any>, quotas?: Record<string, any> }} options
 */
export function projectOpenCodeInventory({
  providers,
  models,
  providerPolicy = {},
  modelPolicy = {},
  evaluations = {},
  health = {},
  quotas = {},
} = {}) {
  const providerRows = records(providers);
  const modelRows = records(models);
  const providerByID = new Map(providerRows.map((provider) => [provider.id, provider]));
  const candidates = [];
  const diagnostics = [];
  const seen = new Set();

  for (const model of modelRows) {
    const id = `${model?.providerID ?? ""}/${model?.id ?? ""}`;
    if (!model || typeof model.providerID !== "string" || typeof model.id !== "string") {
      diagnostics.push({ id: "(invalid)", reason: "malformed model inventory entry" });
      continue;
    }
    if (seen.has(id)) {
      diagnostics.push({ id, reason: "duplicate model identity in OpenCode inventory" });
      continue;
    }
    seen.add(id);

    const provider = providerByID.get(model.providerID);
    if (!provider) {
      diagnostics.push({ id, reason: "model provider missing from active provider inventory" });
      continue;
    }
    const policy = { ...(providerPolicy[model.providerID] ?? {}), ...(modelPolicy[id] ?? {}) };
    const evaluation = evaluations[id] ?? {};
    const modelHealth = health[id] ?? {};
    const quota = quotas[id] ?? quotas[model.providerID] ?? policy.quota ?? { status: "unknown" };
    const revision = fingerprintOpenCodeModel(model);

    candidates.push({
      id,
      provider: model.providerID,
      modelID: model.id,
      providerName: provider.name ?? model.providerID,
      modelName: model.name ?? model.id,
      modelRevision: revision,
      enabled: model.enabled === true && provider.activation !== "disabled",
      availability: policy.availability === "available" && model.status === "active" ? "available" : "unknown",
      health: modelHealth.status ?? "unknown",
      billing: policy.billing,
      noPaidOverageConfirmed: policy.noPaidOverageConfirmed === true,
      paidOverageRisk: policy.paidOverageRisk === true,
      maxConcurrent: policy.maxConcurrent ?? 1,
      allowedTasks: Array.isArray(policy.allowedTasks) ? policy.allowedTasks : undefined,
      providerPriority: policy.providerPriority ?? 100,
      execution: policy.execution,
      allowedDataClasses: Array.isArray(policy.allowedDataClasses) ? policy.allowedDataClasses : [],
      quota,
      taskScores: evaluation.taskScores ?? {},
      qualityEvidence: evaluation.qualityEvidence,
      reliability: modelHealth.reliability,
      toolReliability: modelHealth.toolReliability,
      latencyMs: modelHealth.latencyMs,
      capabilities: {
        tools: model.capabilities?.tools === true,
        structuredOutput: policy.verifiedCapabilities?.structuredOutput === true,
        streaming: policy.verifiedCapabilities?.streaming === true,
        contextTokens: model.limit?.context ?? 0,
        outputTokens: model.limit?.output ?? 0,
      },
    });
  }

  return Object.freeze({
    candidates: Object.freeze(candidates),
    diagnostics: Object.freeze(diagnostics),
    counts: Object.freeze({
      providers: providerRows.length,
      models: modelRows.length,
      candidates: candidates.length,
      diagnostics: diagnostics.length,
    }),
  });
}

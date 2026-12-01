// @bun
// src/index.ts
import { Plugin, Skill } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";

// core/cross-process-local-lease.mjs
import { randomUUID } from "crypto";
import { hostname } from "os";
import path from "path";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "fs/promises";

// core/windows-process-identity.mjs
import { execFile } from "child_process";
import { promisify } from "util";
var execFileAsync = promisify(execFile);
async function getWindowsProcessStartIdentity(pid) {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0)
    return Object.freeze({ status: "unknown" });
  const powershell = process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "powershell.exe";
  const script = `try { $p=Get-Process -Id ${pid} -ErrorAction Stop; "FOUND:" + $p.StartTime.ToUniversalTime().Ticks } catch { if ($_.FullyQualifiedErrorId -like "NoProcessFoundForGivenId*") { "ABSENT" } else { "UNKNOWN" } }`;
  try {
    const { stdout } = await execFileAsync(powershell, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script
    ], { windowsHide: true, timeout: 3000, maxBuffer: 4096 });
    const value = stdout.trim();
    if (value === "ABSENT")
      return Object.freeze({ status: "absent" });
    if (value === "UNKNOWN")
      return Object.freeze({ status: "unknown" });
    const match = /^FOUND:(\d{10,})$/.exec(value);
    if (match)
      return Object.freeze({ status: "found", identity: match[1] });
    return Object.freeze({ status: "unknown" });
  } catch {
    return Object.freeze({ status: "unknown" });
  }
}

// core/cross-process-local-lease.mjs
class LeaseBusyError extends Error {
  constructor(message = "A local-model subagent lease is already held") {
    super(message);
    this.name = "LeaseBusyError";
  }
}

class LeaseOwnershipError extends Error {
  constructor(message = "Lease ownership could not be verified") {
    super(message);
    this.name = "LeaseOwnershipError";
  }
}

class LeaseStateError extends Error {
  constructor(message = "Lease state is missing, malformed, or ambiguous; failing closed") {
    super(message);
    this.name = "LeaseStateError";
  }
}
var SCHEMA_VERSION = 1;
var OWNER_FILE = "owner.json";
function defaultRoot(env = process.env, home = process.env.USERPROFILE ?? process.env.HOME ?? ".") {
  const base = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return path.join(base, "SmartModelOrchestrator", "leases");
}
function defaultLeaseRoot(env = process.env, home = process.env.USERPROFILE ?? process.env.HOME ?? ".") {
  return defaultRoot(env, home);
}
function parseOwner(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new LeaseStateError("Lease owner metadata is not valid JSON");
  }
  if (!value || value.schemaVersion !== SCHEMA_VERSION || typeof value.token !== "string" || !value.token || !Number.isSafeInteger(value.pid) || value.pid <= 0 || typeof value.host !== "string" || !value.host || typeof value.processIdentity !== "string" || !/^\d{10,}$/.test(value.processIdentity) || typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))) {
    throw new LeaseStateError("Lease owner metadata failed schema validation");
  }
  return value;
}
function normalizeIdentity(result) {
  if (typeof result === "string" && /^\d{10,}$/.test(result))
    return { status: "found", identity: result };
  if (result && ["found", "absent", "unknown"].includes(result.status)) {
    if (result.status === "found" && typeof result.identity === "string" && /^\d{10,}$/.test(result.identity))
      return { status: "found", identity: result.identity };
    if (result.status !== "found")
      return { status: result.status };
  }
  return { status: "unknown" };
}
async function readIdentity(getProcessIdentity, pid) {
  try {
    return normalizeIdentity(await getProcessIdentity(pid));
  } catch {
    return { status: "unknown" };
  }
}
async function removeIfEmpty(directory) {
  try {
    const names = await readdir(directory);
    if (names.length === 0)
      await rm(directory);
  } catch {}
}
async function restoreOrPreserve(tombstone, directory) {
  try {
    await access(directory);
    return false;
  } catch (error) {
    if (error?.code !== "ENOENT")
      return false;
  }
  try {
    await rename(tombstone, directory);
    return true;
  } catch {
    return false;
  }
}

class CrossProcessLocalLease {
  #directory;
  #token;
  #released = false;
  constructor({
    rootDirectory = defaultRoot(),
    slot = "local-subagent",
    pid = process.pid,
    host = hostname(),
    getProcessIdentity = getWindowsProcessStartIdentity
  } = {}) {
    if (!path.isAbsolute(rootDirectory))
      throw new TypeError("rootDirectory must be absolute");
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(slot))
      throw new TypeError("invalid lease slot");
    if (!Number.isSafeInteger(pid) || pid <= 0)
      throw new TypeError("invalid process id");
    this.#directory = path.join(rootDirectory, slot);
    this.pid = pid;
    this.host = host;
    this.getProcessIdentity = getProcessIdentity;
  }
  get directory() {
    return this.#directory;
  }
  async acquire({ signal, purpose = "local-model-subagent" } = {}) {
    if (signal?.aborted)
      throw abortError(signal.reason);
    if (this.#token)
      throw new Error("This lease instance already owns a lease");
    await mkdir(path.dirname(this.#directory), { recursive: true });
    try {
      await mkdir(this.#directory);
    } catch (error) {
      if (error?.code === "EEXIST")
        throw new LeaseBusyError;
      throw error;
    }
    const token = randomUUID();
    const identity = await readIdentity(this.getProcessIdentity, this.pid);
    if (identity.status !== "found") {
      await removeIfEmpty(this.#directory);
      throw new LeaseStateError("Could not verify Windows process creation identity; refusing local admission");
    }
    const owner = {
      schemaVersion: SCHEMA_VERSION,
      processIdentity: identity.identity,
      token,
      pid: this.pid,
      host: this.host,
      createdAt: new Date().toISOString(),
      purpose: String(purpose).slice(0, 160)
    };
    try {
      if (signal?.aborted)
        throw abortError(signal.reason);
      await writeFile(path.join(this.#directory, OWNER_FILE), JSON.stringify(owner), { flag: "wx" });
      this.#token = token;
      return Object.freeze({ token, pid: this.pid, host: this.host, directory: this.#directory });
    } catch (error) {
      await removeIfEmpty(this.#directory);
      throw error;
    }
  }
  async release() {
    if (this.#released)
      return false;
    if (!this.#token)
      throw new LeaseOwnershipError("This instance does not own a lease");
    let owner;
    try {
      owner = parseOwner(await readFile(path.join(this.#directory, OWNER_FILE), "utf8"));
    } catch (error) {
      throw new LeaseOwnershipError(error.message);
    }
    const currentIdentity = await readIdentity(this.getProcessIdentity, this.pid);
    if (owner.token !== this.#token || owner.pid !== this.pid || owner.host !== this.host || currentIdentity.status !== "found" || currentIdentity.identity !== owner.processIdentity) {
      throw new LeaseOwnershipError("Lease token or process identity does not match");
    }
    const tombstone = `${this.#directory}.released.${this.#token}`;
    try {
      await rename(this.#directory, tombstone);
    } catch (error) {
      throw new LeaseOwnershipError(`Could not atomically release lease: ${error.message}`);
    }
    let movedOwner;
    try {
      movedOwner = parseOwner(await readFile(path.join(tombstone, OWNER_FILE), "utf8"));
    } catch {
      await restoreOrPreserve(tombstone, this.#directory);
      throw new LeaseOwnershipError("Moved lease metadata could not be revalidated; refusing deletion");
    }
    if (movedOwner.token !== this.#token || movedOwner.pid !== this.pid || movedOwner.host !== this.host || movedOwner.processIdentity !== owner.processIdentity) {
      await restoreOrPreserve(tombstone, this.#directory);
      throw new LeaseOwnershipError("Lease changed during release; refusing to delete another owner");
    }
    await rm(tombstone, { recursive: true, force: false });
    this.#released = true;
    this.#token = undefined;
    return true;
  }
  static async inspect({ rootDirectory = defaultRoot(), slot = "local-subagent" } = {}) {
    const directory = path.join(rootDirectory, slot);
    try {
      const owner = parseOwner(await readFile(path.join(directory, OWNER_FILE), "utf8"));
      return Object.freeze({
        held: true,
        owner: { pid: owner.pid, host: owner.host, createdAt: owner.createdAt, purpose: owner.purpose }
      });
    } catch (error) {
      if (error?.code === "ENOENT") {
        try {
          await access(directory);
          throw new LeaseStateError("Lease directory exists without readable owner metadata");
        } catch (nested) {
          if (nested instanceof LeaseStateError)
            throw nested;
          if (nested?.code === "ENOENT")
            return Object.freeze({ held: false });
          throw new LeaseStateError("Lease directory state is inaccessible");
        }
      }
      throw error instanceof LeaseStateError ? error : new LeaseStateError(error.message);
    }
  }
  static async recoverIfOwnerDead({
    rootDirectory = defaultRoot(),
    slot = "local-subagent",
    currentHost = hostname(),
    getProcessIdentity = getWindowsProcessStartIdentity
  } = {}) {
    const directory = path.join(rootDirectory, slot);
    let owner;
    try {
      owner = parseOwner(await readFile(path.join(directory, OWNER_FILE), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT")
        return Object.freeze({ recovered: false, reason: "no-lease" });
      throw error instanceof LeaseStateError ? error : new LeaseStateError(error.message);
    }
    if (owner.host !== currentHost)
      return Object.freeze({ recovered: false, reason: "different-host" });
    const identity = await readIdentity(getProcessIdentity, owner.pid);
    if (identity.status === "unknown")
      return Object.freeze({ recovered: false, reason: "owner-identity-unknown" });
    if (identity.status === "found" && identity.identity === owner.processIdentity)
      return Object.freeze({ recovered: false, reason: "owner-process-alive" });
    const tombstone = `${directory}.recovery.${randomUUID()}`;
    try {
      await rename(directory, tombstone);
    } catch (error) {
      if (error?.code === "ENOENT")
        return Object.freeze({ recovered: false, reason: "lease-changed" });
      throw new LeaseStateError(`Could not isolate stale lease: ${error.message}`);
    }
    let movedOwner;
    try {
      movedOwner = parseOwner(await readFile(path.join(tombstone, OWNER_FILE), "utf8"));
    } catch {
      await restoreOrPreserve(tombstone, directory);
      throw new LeaseStateError("Moved stale lease metadata could not be revalidated");
    }
    if (movedOwner.token !== owner.token || movedOwner.pid !== owner.pid || movedOwner.host !== owner.host || movedOwner.processIdentity !== owner.processIdentity) {
      await restoreOrPreserve(tombstone, directory);
      return Object.freeze({ recovered: false, reason: "lease-changed" });
    }
    await rm(tombstone, { recursive: true, force: false });
    return Object.freeze({
      recovered: true,
      reason: identity.status === "absent" ? "owner-process-absent" : "owner-pid-reused"
    });
  }
}
function abortError(reason) {
  const error = new Error(reason ? String(reason) : "Local lease acquisition cancelled");
  error.name = "AbortError";
  return error;
}

// core/selector.mjs
var BILLING = Object.freeze({
  SUBSCRIPTION: "included_subscription",
  FREE: "free",
  LOCAL: "local",
  METERED: "metered"
});
var TASKS = Object.freeze({
  research: { tiers: [BILLING.SUBSCRIPTION, BILLING.FREE, BILLING.LOCAL], min: 0.62, tools: true },
  architecture: { tiers: [BILLING.SUBSCRIPTION, BILLING.FREE, BILLING.LOCAL], min: 0.68, tools: true },
  review: { tiers: [BILLING.SUBSCRIPTION, BILLING.FREE, BILLING.LOCAL], min: 0.65, tools: true },
  reasoning: { tiers: [BILLING.SUBSCRIPTION, BILLING.FREE, BILLING.LOCAL], min: 0.62, tools: false },
  coding: { tiers: [BILLING.LOCAL, BILLING.FREE, BILLING.SUBSCRIPTION], min: 0.62, tools: true },
  debugging: { tiers: [BILLING.LOCAL, BILLING.FREE, BILLING.SUBSCRIPTION], min: 0.62, tools: true },
  testing: { tiers: [BILLING.LOCAL, BILLING.FREE, BILLING.SUBSCRIPTION], min: 0.6, tools: true },
  routine: { tiers: [BILLING.LOCAL, BILLING.FREE, BILLING.SUBSCRIPTION], min: 0.55, tools: false }
});
var DATA = new Set(["public", "internal", "confidential", "secret"]);
var VALID_BILLING = new Set(Object.values(BILLING));
var EVIDENCE_SUITE = "smo-benchmark-v1";
var MIN_EVIDENCE_SAMPLES = 12;
var MAX_QUOTA_AGE_MS = 15 * 60 * 1000;
var DEFAULT_EVIDENCE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
var num = (value, fallback = 0) => Number.isFinite(value) ? value : fallback;
function validateEvidence(candidate, task, now, maxAgeMs) {
  const evidence = candidate.qualityEvidence;
  const reasons = [];
  if (!evidence || evidence.status !== "verified")
    reasons.push("verified benchmark evidence missing");
  if (evidence?.suiteVersion !== EVIDENCE_SUITE)
    reasons.push("unsupported benchmark suite");
  if (typeof evidence?.runId !== "string" || !evidence.runId)
    reasons.push("benchmark run ID missing");
  if (typeof evidence?.modelRevision !== "string" || !evidence.modelRevision || evidence.modelRevision !== candidate.modelRevision)
    reasons.push("benchmark does not match model revision");
  const taskSamples = evidence?.taskSampleCounts?.[task];
  if (!Number.isSafeInteger(taskSamples) || taskSamples < MIN_EVIDENCE_SAMPLES)
    reasons.push("insufficient benchmark samples for requested task");
  if (!Number.isSafeInteger(evidence?.sampleCount) || evidence.sampleCount < MIN_EVIDENCE_SAMPLES)
    reasons.push("insufficient benchmark sample count");
  if (!/^[a-f0-9]{64}$/i.test(evidence?.artifactSha256 ?? ""))
    reasons.push("benchmark artifact digest missing");
  if (!Array.isArray(evidence?.tasks) || !evidence.tasks.includes(task))
    reasons.push("benchmark does not cover requested task");
  const evaluatedAt = Date.parse(evidence?.evaluatedAt ?? "");
  if (!Number.isFinite(evaluatedAt))
    reasons.push("benchmark timestamp missing or invalid");
  else if (evaluatedAt > now + 5 * 60 * 1000)
    reasons.push("benchmark timestamp is in the future");
  else if (now - evaluatedAt > maxAgeMs)
    reasons.push("benchmark evidence is stale");
  const score = candidate.taskScores?.[task];
  if (!Number.isFinite(score) || score < 0 || score > 1)
    reasons.push("task score is missing or outside 0..1");
  return { ok: reasons.length === 0, reasons, taskScore: num(score) };
}
function evaluate(candidate, request, policy, allowMetered, now, maxAgeMs) {
  const reasons = [];
  if (!candidate || typeof candidate !== "object")
    return { ok: false, reasons: ["invalid candidate"] };
  if (candidate.enabled !== true)
    reasons.push("not enabled");
  if (candidate.availability !== "available")
    reasons.push("not confirmed available");
  if (candidate.health !== "healthy")
    reasons.push("health not confirmed healthy");
  if (!VALID_BILLING.has(candidate.billing))
    reasons.push("unknown billing class");
  if (candidate.billing === BILLING.METERED && !allowMetered)
    reasons.push("metered billing is not authorized");
  const quotaObservedAt = Date.parse(candidate.quota?.observedAt ?? "");
  const quotaFresh = Number.isFinite(quotaObservedAt) && quotaObservedAt <= now + 5 * 60 * 1000 && now - quotaObservedAt <= MAX_QUOTA_AGE_MS;
  if (candidate.billing === BILLING.FREE && candidate.paidOverageRisk === true && candidate.noPaidOverageConfirmed !== true)
    reasons.push("free-tier provider may fall through to paid billing; no-spend guard is not owner-confirmed");
  if (candidate.billing === BILLING.SUBSCRIPTION && candidate.noPaidOverageConfirmed !== true)
    reasons.push("subscription overage protection is not owner-confirmed");
  if (candidate.billing === BILLING.SUBSCRIPTION && (candidate.quota?.status !== "available" || !quotaFresh))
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
  if (!DATA.has(dataClass))
    reasons.push("unknown data classification");
  if (!(candidate.allowedDataClasses ?? []).includes(dataClass))
    reasons.push(`provider not approved for ${dataClass} data`);
  const evidence = validateEvidence(candidate, request.task, now, maxAgeMs);
  reasons.push(...evidence.reasons);
  if (evidence.ok && evidence.taskScore < policy.min)
    reasons.push("task quality below minimum threshold");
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
  const toolReliability = request.requiresTools ? Math.max(0, Math.min(1, num(candidate.toolReliability, 0.5))) : 0.5;
  const latency = 1 / (1 + Math.max(0, num(candidate.latencyMs, 1e4)) / 5000);
  let quota = 0.5;
  if (quotaFresh && Number.isFinite(candidate.quota?.remainingTokens) && Number.isFinite(candidate.quota?.dailyTokenLimit) && candidate.quota.dailyTokenLimit > 0) {
    quota = Math.max(0, Math.min(1, candidate.quota.remainingTokens / candidate.quota.dailyTokenLimit));
  }
  return Number((taskScore * 0.7 + toolReliability * 0.1 + context * 0.07 + reliability * 0.07 + latency * 0.03 + quota * 0.03).toFixed(6));
}
function rankModels({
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
  maxEvidenceAgeMs = DEFAULT_EVIDENCE_MAX_AGE_MS
} = {}) {
  const base = TASKS[task];
  if (!base)
    throw new TypeError(`Unsupported task type: ${String(task)}`);
  if (!Array.isArray(candidates))
    throw new TypeError("candidates must be an array");
  if (!Number.isFinite(now) || !Number.isFinite(maxEvidenceAgeMs) || maxEvidenceAgeMs < 0)
    throw new TypeError("invalid evidence clock/policy");
  const tiers = [...policyOverrides.tiers ?? base.tiers];
  if (allowMetered && !tiers.includes(BILLING.METERED)) {
    const freeIndex = tiers.indexOf(BILLING.FREE);
    tiers.splice(freeIndex < 0 ? tiers.length : freeIndex, 0, BILLING.METERED);
  }
  const policy = { ...base, ...policyOverrides, tiers };
  const request = {
    task,
    dataClass,
    requiredContextTokens,
    requiredOutputTokens,
    requiresTools: requiresTools ?? policy.tools,
    requiresStructuredOutput,
    requiresStreaming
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
      candidate,
      tier,
      providerPriority: candidate.providerPriority ?? 100,
      taskScore: verdict.taskScore,
      score: score(candidate, verdict.taskScore, request, verdict.quotaFresh),
      quotaFresh: verdict.quotaFresh
    });
  }
  eligible.sort((left, right) => left.tier - right.tier || left.providerPriority - right.providerPriority || right.score - left.score || String(left.candidate.id).localeCompare(String(right.candidate.id)));
  const ranked = eligible.map((item, index) => ({
    rank: index + 1,
    id: item.candidate.id,
    provider: item.candidate.provider,
    billing: item.candidate.billing,
    providerPriority: item.providerPriority,
    score: item.score,
    taskScore: item.taskScore,
    reason: `Eligible ${item.candidate.billing} model; task-fit ${item.taskScore.toFixed(2)}; tier priority ${item.tier + 1}.`,
    warnings: item.candidate.billing === BILLING.FREE && (!item.quotaFresh || item.candidate.quota?.status === "unknown") ? ["free quota unknown or stale; remaining capacity is not guaranteed"] : []
  }));
  return {
    selected: ranked[0] ?? null,
    ranked,
    rejected,
    policy: { task, tiers: [...policy.tiers], minQuality: policy.min }
  };
}

// core/opencode-catalog.mjs
import { createHash } from "crypto";
function records(value) {
  if (Array.isArray(value))
    return value;
  if (Array.isArray(value?.data))
    return value.data;
  return [];
}
function fingerprintOpenCodeModel(model) {
  if (!model || typeof model !== "object" || typeof model.providerID !== "string" || typeof model.id !== "string") {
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
      input: [...model.capabilities?.input ?? []].sort(),
      output: [...model.capabilities?.output ?? []].sort()
    }
  };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
function projectOpenCodeInventory({
  providers,
  models,
  providerPolicy = {},
  modelPolicy = {},
  evaluations = {},
  health = {},
  quotas = {}
} = {}) {
  const providerRows = records(providers);
  const modelRows = records(models);
  const providerByID = new Map(providerRows.map((provider) => [provider.id, provider]));
  const candidates = [];
  const diagnostics = [];
  const seen = new Set;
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
    const policy = { ...providerPolicy[model.providerID] ?? {}, ...modelPolicy[id] ?? {} };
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
        outputTokens: model.limit?.output ?? 0
      }
    });
  }
  return Object.freeze({
    candidates: Object.freeze(candidates),
    diagnostics: Object.freeze(diagnostics),
    counts: Object.freeze({
      providers: providerRows.length,
      models: modelRows.length,
      candidates: candidates.length,
      diagnostics: diagnostics.length
    })
  });
}

// core/policy-config.mjs
var BILLING2 = new Set(["included_subscription", "free", "local", "metered"]);
var EXECUTION = new Set(["cloud", "local"]);
var DATA2 = new Set(["public", "internal", "confidential", "secret"]);
var TASKS2 = new Set(["research", "architecture", "review", "reasoning", "coding", "debugging", "testing", "routine"]);
var SENSITIVE_KEY = /(api.?key|access.?token|refresh.?token|password|secret|private.?key|credential)/i;
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function add(errors, path, message) {
  errors.push({ path, message });
}
function inspectNoSecrets(value, path, errors) {
  if (!isRecord(value) && !Array.isArray(value))
    return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path ? `${path}.${key}` : key;
    if (SENSITIVE_KEY.test(key))
      add(errors, childPath, "secrets and credentials must never be stored in plugin options");
    if (isRecord(child) || Array.isArray(child))
      inspectNoSecrets(child, childPath, errors);
  }
}
function validatePolicyEntry(entry, path, errors) {
  if (!isRecord(entry)) {
    add(errors, path, "must be an object");
    return;
  }
  if (entry.billing !== undefined && !BILLING2.has(entry.billing))
    add(errors, `${path}.billing`, "unsupported billing class");
  if (entry.execution !== undefined && !EXECUTION.has(entry.execution))
    add(errors, `${path}.execution`, "must be cloud or local");
  if (entry.billing === "local" && entry.execution !== "local")
    add(errors, path, "local billing requires local execution");
  if (entry.billing && entry.billing !== "local" && entry.execution === "local")
    add(errors, path, "cloud billing classes cannot use local execution");
  if (entry.availability !== undefined && !["available", "unknown", "unavailable"].includes(entry.availability))
    add(errors, `${path}.availability`, "unsupported availability state");
  if (entry.allowedDataClasses !== undefined && (!Array.isArray(entry.allowedDataClasses) || entry.allowedDataClasses.some((item) => !DATA2.has(item))))
    add(errors, `${path}.allowedDataClasses`, "must contain only recognized data classes");
  if (entry.paidOverageRisk !== undefined && typeof entry.paidOverageRisk !== "boolean")
    add(errors, path + ".paidOverageRisk", "must be boolean");
  if (entry.noPaidOverageConfirmed !== undefined && typeof entry.noPaidOverageConfirmed !== "boolean")
    add(errors, path + ".noPaidOverageConfirmed", "must be boolean");
  if (entry.providerPriority !== undefined && (!Number.isSafeInteger(entry.providerPriority) || entry.providerPriority < 0 || entry.providerPriority > 100))
    add(errors, path + ".providerPriority", "must be an integer from 0 to 100");
  if (entry.allowedTasks !== undefined && (!Array.isArray(entry.allowedTasks) || entry.allowedTasks.length === 0 || new Set(entry.allowedTasks).size !== entry.allowedTasks.length || entry.allowedTasks.some((task) => !TASKS2.has(task))))
    add(errors, path + ".allowedTasks", "must be a non-empty unique list of supported task names");
  if (entry.maxConcurrent !== undefined && (!Number.isSafeInteger(entry.maxConcurrent) || entry.maxConcurrent < 1 || entry.maxConcurrent > 32))
    add(errors, `${path}.maxConcurrent`, "must be an integer from 1 to 32");
  if (entry.verifiedCapabilities !== undefined) {
    if (!isRecord(entry.verifiedCapabilities))
      add(errors, `${path}.verifiedCapabilities`, "must be an object");
    else
      for (const key of ["tools", "structuredOutput", "streaming"]) {
        if (entry.verifiedCapabilities[key] !== undefined && typeof entry.verifiedCapabilities[key] !== "boolean")
          add(errors, `${path}.verifiedCapabilities.${key}`, "must be boolean");
      }
  }
  if (entry.quota !== undefined) {
    const quota = entry.quota;
    if (!isRecord(quota))
      add(errors, `${path}.quota`, "must be an object");
    else {
      if (!["available", "unknown", "exhausted"].includes(quota.status))
        add(errors, `${path}.quota.status`, "must be available, unknown, or exhausted");
      if (quota.status === "available" && (typeof quota.observedAt !== "string" || !Number.isFinite(Date.parse(quota.observedAt))))
        add(errors, `${path}.quota.observedAt`, "fresh quota observations require an ISO timestamp");
      for (const key of ["remainingTokens", "dailyTokenLimit"]) {
        if (quota[key] !== undefined && (!Number.isFinite(quota[key]) || quota[key] < 0))
          add(errors, `${path}.quota.${key}`, "must be a non-negative finite number");
      }
      if (quota.resetAt !== undefined && (typeof quota.resetAt !== "string" || !Number.isFinite(Date.parse(quota.resetAt))))
        add(errors, `${path}.quota.resetAt`, "must be an ISO timestamp");
    }
  }
}
function validateRoutingConfig(options = {}) {
  const errors = [];
  if (!isRecord(options))
    return [{ path: "options", message: "must be an object" }];
  inspectNoSecrets(options, "options", errors);
  for (const key of ["providerPolicy", "modelPolicy"]) {
    const map = options[key];
    if (map === undefined)
      continue;
    if (!isRecord(map)) {
      add(errors, `options.${key}`, "must be an object keyed by provider or provider/model ID");
      continue;
    }
    for (const [id, entry] of Object.entries(map)) {
      if (!id || id.includes("..") || id.includes("\\") || id.startsWith("/"))
        add(errors, `options.${key}.${id}`, "invalid provider/model key");
      validatePolicyEntry(entry, `options.${key}.${id}`, errors);
    }
  }
  if (options.defaultDataClass !== undefined && !DATA2.has(options.defaultDataClass))
    add(errors, "options.defaultDataClass", "must be a recognized data class");
  if (options.dataClassByTask !== undefined) {
    if (!isRecord(options.dataClassByTask))
      add(errors, "options.dataClassByTask", "must be an object keyed by task");
    else
      for (const [task, dataClass] of Object.entries(options.dataClassByTask)) {
        if (!TASKS2.has(task))
          add(errors, "options.dataClassByTask." + task, "unsupported task");
        if (!DATA2.has(dataClass))
          add(errors, "options.dataClassByTask." + task, "must be a recognized data class");
      }
  }
  if (options.globalCloudConcurrency !== undefined && (!Number.isSafeInteger(options.globalCloudConcurrency) || options.globalCloudConcurrency < 1 || options.globalCloudConcurrency > 16))
    add(errors, "options.globalCloudConcurrency", "must be an integer from 1 to 16");
  if (options.allowMetered !== undefined && typeof options.allowMetered !== "boolean")
    add(errors, "options.allowMetered", "must be boolean");
  const evaluations = options.evaluations;
  if (evaluations !== undefined) {
    if (!isRecord(evaluations))
      add(errors, "options.evaluations", "must be an object keyed by provider/model ID");
    else
      for (const [id, evaluation] of Object.entries(evaluations)) {
        const path = `options.evaluations.${id}`;
        if (!isRecord(evaluation)) {
          add(errors, path, "must be an object");
          continue;
        }
        if (!isRecord(evaluation.taskScores))
          add(errors, `${path}.taskScores`, "must be an object");
        else
          for (const [task, score] of Object.entries(evaluation.taskScores)) {
            if (!TASKS2.has(task) || !Number.isFinite(score) || score < 0 || score > 1)
              add(errors, `${path}.taskScores.${task}`, "must be a supported task score in the range 0..1");
          }
        if (evaluation.qualityEvidence !== undefined) {
          const evidence = evaluation.qualityEvidence;
          if (!isRecord(evidence))
            add(errors, `${path}.qualityEvidence`, "must be an object");
          else {
            if (evidence.status !== "verified")
              add(errors, `${path}.qualityEvidence.status`, "must be verified");
            if (typeof evidence.modelRevision !== "string" || !evidence.modelRevision)
              add(errors, `${path}.qualityEvidence.modelRevision`, "must bind evidence to an exact model revision");
            if (!isRecord(evidence.taskSampleCounts))
              add(errors, path + ".qualityEvidence.taskSampleCounts", "must provide per-task sample counts");
            else
              for (const task of evidence.tasks ?? []) {
                if (!Number.isSafeInteger(evidence.taskSampleCounts[task]) || evidence.taskSampleCounts[task] < 12)
                  add(errors, path + ".qualityEvidence.taskSampleCounts." + task, "each claimed task requires at least 12 samples");
              }
            if (!Number.isSafeInteger(evidence.sampleCount) || evidence.sampleCount < 12)
              add(errors, `${path}.qualityEvidence.sampleCount`, "must be at least 12");
            if (!/^[a-f0-9]{64}$/i.test(evidence.artifactSha256 ?? ""))
              add(errors, `${path}.qualityEvidence.artifactSha256`, "must be a SHA-256 digest");
            if (!Array.isArray(evidence.tasks) || evidence.tasks.some((task) => !TASKS2.has(task)))
              add(errors, `${path}.qualityEvidence.tasks`, "must list supported benchmark tasks");
            if (typeof evidence.evaluatedAt !== "string" || !Number.isFinite(Date.parse(evidence.evaluatedAt)))
              add(errors, `${path}.qualityEvidence.evaluatedAt`, "must be an ISO timestamp");
            if (evidence.suiteVersion !== "smo-benchmark-v1")
              add(errors, `${path}.qualityEvidence.suiteVersion`, "unsupported benchmark suite version");
            if (typeof evidence.runId !== "string" || !evidence.runId)
              add(errors, `${path}.qualityEvidence.runId`, "must identify the benchmark run");
          }
        }
      }
  }
  if (options.quotas && isRecord(options.quotas)) {
    for (const [id, quota] of Object.entries(options.quotas)) {
      validatePolicyEntry({ quota }, "options.quotas." + id, errors);
    }
  }
  for (const key of ["health", "quotas"]) {
    if (options[key] !== undefined && !isRecord(options[key]))
      add(errors, `options.${key}`, "must be an object keyed by provider/model ID");
  }
  if (options.health && isRecord(options.health)) {
    for (const [id, health] of Object.entries(options.health)) {
      const path = `options.health.${id}`;
      if (!isRecord(health)) {
        add(errors, path, "must be an object");
        continue;
      }
      if (health.status !== undefined && !["healthy", "unhealthy", "unknown"].includes(health.status))
        add(errors, `${path}.status`, "invalid health status");
      for (const key of ["reliability", "toolReliability"]) {
        if (health[key] !== undefined && (!Number.isFinite(health[key]) || health[key] < 0 || health[key] > 1))
          add(errors, `${path}.${key}`, "must be a number in the range 0..1");
      }
      if (health.latencyMs !== undefined && (!Number.isFinite(health.latencyMs) || health.latencyMs < 0))
        add(errors, `${path}.latencyMs`, "must be a non-negative number");
    }
  }
  return errors;
}
function assertRoutingConfig(options) {
  const errors = validateRoutingConfig(options);
  if (errors.length) {
    const summary = errors.map((error) => `${error.path}: ${error.message}`).join(`
`);
    throw new TypeError(`Invalid Smart Model Orchestrator configuration:
${summary}`);
  }
  return true;
}

// core/content-safety.mjs
var PATTERNS = Object.freeze([
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)\s*[:=]\s*["']?[^"' \r\n]{8,}/i
]);
function containsPotentialSecret(value) {
  if (typeof value !== "string")
    throw new TypeError("secret scan input must be a string");
  return PATTERNS.some((pattern) => pattern.test(value));
}

// core/child-permissions.mjs
var SECRET_PATTERNS = Object.freeze([
  "*.env",
  "*.env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_ed25519*",
  "*credentials*",
  "*secrets*"
]);
var FILE_ACTIONS = Object.freeze(["read", "edit", "write", "apply_patch", "glob", "grep"]);
var SECRET_DENY_RULES = Object.freeze(SECRET_PATTERNS.flatMap((resource) => FILE_ACTIONS.map((action) => Object.freeze({ action, resource, effect: "deny" }))));
function buildChildPermissions(parentPermissions, { isLocal, dataClass }) {
  if (parentPermissions !== undefined && !Array.isArray(parentPermissions))
    throw new TypeError("parent session permissions must be an array");
  if (typeof isLocal !== "boolean")
    throw new TypeError("isLocal must be boolean");
  if (!["public", "internal", "confidential", "secret"].includes(dataClass))
    throw new TypeError("invalid owner-assigned data class");
  const inherited = (parentPermissions ?? []).map((rule) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule))
      throw new TypeError("parent permission rule is malformed");
    return { ...rule };
  });
  const result = [...inherited, ...SECRET_DENY_RULES.map((rule) => ({ ...rule }))];
  if (!isLocal && dataClass === "public") {
    result.push({ action: "*", resource: "*", effect: "deny" });
  } else if (!isLocal) {
    result.push({ action: "bash", resource: "*", effect: "ask" });
  }
  return result;
}

// core/child-drain.mjs
async function drainChildBeforeLeaseRelease(session, sessionID, logger = console) {
  if (!session || typeof session.interrupt !== "function" || typeof session.wait !== "function")
    throw new TypeError("session interrupt/wait APIs are required");
  if (typeof sessionID !== "string" || !sessionID)
    throw new TypeError("sessionID is required");
  try {
    await session.interrupt({ sessionID, resume: false });
  } catch (error) {
    logger.error("SMO could not confirm child interruption; checking terminal state", error);
  }
  try {
    await session.wait({ sessionID });
    return true;
  } catch (error) {
    logger.error("SMO could not confirm child termination; admission lease must be retained", error);
    return false;
  }
}

// core/cross-process-cloud-slot.mjs
import path2 from "path";
function abortError2(reason) {
  const error = new Error(reason ? String(reason) : "Cloud concurrency admission cancelled");
  error.name = "AbortError";
  return error;
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(abortError2(signal.reason));
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError2(signal.reason));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function tryAcquire({ rootDirectory, prefix, capacity, signal, purpose, leaseFactory }) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 32)
    throw new TypeError("capacity must be an integer from 1 to 32");
  for (let index = 1;index <= capacity; index++) {
    if (signal?.aborted)
      throw abortError2(signal.reason);
    const lease = leaseFactory({ rootDirectory, slot: prefix + "-" + index });
    try {
      await lease.acquire({ signal, purpose });
      return lease;
    } catch (error) {
      if (!(error instanceof LeaseBusyError))
        throw error;
    }
  }
  return null;
}
async function acquireCloudSlot({
  rootDirectory,
  providerID,
  providerMax = 1,
  globalMax = 4,
  signal,
  purpose = "cloud-model-subagent",
  pollIntervalMs = 750,
  maxWaitMs = 6 * 60 * 60 * 1000,
  leaseFactory = (options) => new CrossProcessLocalLease(options)
}) {
  if (typeof rootDirectory !== "string" || !path2.isAbsolute(rootDirectory))
    throw new TypeError("rootDirectory must be an absolute path");
  if (typeof providerID !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(providerID))
    throw new TypeError("invalid provider ID");
  if (!Number.isSafeInteger(globalMax) || globalMax < 1 || globalMax > 16)
    throw new TypeError("globalMax must be an integer from 1 to 16");
  if (!Number.isSafeInteger(providerMax) || providerMax < 1 || providerMax > 32)
    throw new TypeError("providerMax must be an integer from 1 to 32");
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 1e4)
    throw new TypeError("pollIntervalMs must be from 10 to 10000 ms");
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 24 * 60 * 60 * 1000)
    throw new TypeError("maxWaitMs must be from 1 ms to 24 hours");
  const globalRoot = path2.join(rootDirectory, "cloud-global");
  const providerRoot = path2.join(rootDirectory, "cloud", providerID);
  const started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    if (signal?.aborted)
      throw abortError2(signal.reason);
    const globalLease = await tryAcquire({
      rootDirectory: globalRoot,
      prefix: "global-cloud",
      capacity: globalMax,
      signal,
      purpose,
      leaseFactory
    });
    if (!globalLease) {
      await delay(pollIntervalMs, signal);
      continue;
    }
    let providerLease;
    try {
      providerLease = await tryAcquire({
        rootDirectory: providerRoot,
        prefix: "cloud-subagent",
        capacity: providerMax,
        signal,
        purpose,
        leaseFactory
      });
    } catch (error) {
      await globalLease.release();
      throw error;
    }
    if (providerLease) {
      let released = false;
      return Object.freeze({
        async release() {
          if (released)
            return false;
          released = true;
          try {
            await providerLease.release();
          } finally {
            await globalLease.release();
          }
          return true;
        }
      });
    }
    await globalLease.release();
    await delay(pollIntervalMs, signal);
  }
  throw new Error("Timed out waiting for global/provider cloud concurrency capacity");
}

// core/host-compatibility.mjs
var SUPPORTED_OPENCODE_VERSION = "2.2.0";
function isSupportedOpenCodeVersion(actual) {
  return typeof actual === "string" && actual === SUPPORTED_OPENCODE_VERSION;
}
function compatibilityMessage(actual) {
  return "Smart Model Orchestrator requires OpenCode " + SUPPORTED_OPENCODE_VERSION + "; detected " + (typeof actual === "string" ? actual : "unknown") + ". Routing remains disabled until this exact host version is reviewed and tested.";
}

// src/index.ts
import { readFile as readFile2 } from "fs/promises";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
var HERE = dirname(fileURLToPath(import.meta.url));
var SKILLS = [
  { id: "smo-model-orchestration", name: "Model Orchestration", file: "../skills/model-orchestration/SKILL.md" },
  { id: "smo-provider-research", name: "Provider Research", file: "../skills/provider-research/SKILL.md" },
  { id: "smo-subagent-concurrency", name: "Subagent Concurrency", file: "../skills/subagent-concurrency/SKILL.md" }
];
var TASK_NAMES = Object.keys(TASKS);
function objectOrEmpty(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function unwrap(response) {
  return response && typeof response === "object" && "data" in response ? response.data : response;
}
function selectAgent(agents, task, requested) {
  const subagents = agents.filter((agent) => agent?.mode === "subagent");
  if (requested) {
    const match = subagents.find((agent) => agent.id === requested);
    if (!match)
      throw new Error(`Requested agent '${requested}' is not an available subagent`);
    return match;
  }
  const preferred = {
    research: "research",
    architecture: "research",
    review: "research",
    reasoning: "planner",
    coding: "code",
    debugging: "code",
    testing: "code",
    routine: "general"
  };
  const exact = subagents.find((agent) => agent.id === preferred[task]);
  if (exact)
    return exact;
  if (subagents.length === 1)
    return subagents[0];
  throw new Error(`No unambiguous subagent for '${task}'. Available subagents: ${subagents.map((agent) => agent.id).join(", ") || "(none)"}. Specify agentID.`);
}
function extractAssistantText(context) {
  const messages = Array.isArray(context) ? context : Array.isArray(context?.messages) ? context.messages : [];
  for (let index = messages.length - 1;index >= 0; index--) {
    const message = messages[index];
    const role = message?.role ?? message?.info?.role;
    if (role !== "assistant")
      continue;
    if (typeof message.content === "string")
      return message.content;
    const parts = Array.isArray(message.parts) ? message.parts : message.content;
    if (Array.isArray(parts)) {
      const text = parts.filter((part) => part && (part.type === "text" || typeof part.text === "string")).map((part) => String(part.text ?? "")).join("");
      if (text)
        return text;
    }
  }
  return "";
}
function abortError3() {
  const error = new Error("Delegation cancelled");
  error.name = "AbortError";
  return error;
}
async function delay2(ms, signal) {
  if (signal?.aborted)
    throw abortError3();
  await new Promise((resolveDelay, reject) => {
    const timer = setTimeout(done, ms);
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    function done() {
      cleanup();
      resolveDelay();
    }
    function onAbort() {
      cleanup();
      reject(abortError3());
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function acquireSlot({
  rootDirectory,
  slotPrefix,
  maxConcurrent,
  signal,
  purpose
}) {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 32)
    throw new Error("Configured provider concurrency must be an integer from 1 to 32");
  const started = Date.now();
  const maxWaitMs = 6 * 60 * 60 * 1000;
  while (Date.now() - started < maxWaitMs) {
    if (signal.aborted)
      throw abortError3();
    for (let index = 1;index <= maxConcurrent; index++) {
      const slot = slotPrefix + "-" + index;
      const state = await CrossProcessLocalLease.inspect({ rootDirectory, slot });
      if (state.held)
        continue;
      const lease = new CrossProcessLocalLease({ rootDirectory, slot });
      try {
        await lease.acquire({ signal, purpose });
        return lease;
      } catch (error) {
        if (!(error instanceof LeaseBusyError))
          throw error;
      }
    }
    await delay2(750, signal);
  }
  throw new Error("Timed out waiting for an available model-concurrency slot");
}
async function buildCandidates(ctx, options) {
  const [providerResponse, modelResponse] = await Promise.all([ctx.provider.list(), ctx.model.list()]);
  const providerPolicy = objectOrEmpty(options.providerPolicy);
  const modelPolicy = objectOrEmpty(options.modelPolicy);
  const evaluations = objectOrEmpty(options.evaluations);
  const health = objectOrEmpty(options.health);
  const quotas = objectOrEmpty(options.quotas);
  return projectOpenCodeInventory({
    providers: unwrap(providerResponse),
    models: unwrap(modelResponse),
    providerPolicy,
    modelPolicy,
    evaluations,
    health,
    quotas
  });
}
var src_default = Plugin.define({
  id: "smart-model-orchestrator",
  async setup(ctx) {
    const options = objectOrEmpty(ctx.options);
    if (options.enabled !== true)
      return;
    if (!isSupportedOpenCodeVersion(ctx.app.version)) {
      console.error(compatibilityMessage(ctx.app.version));
      return;
    }
    assertRoutingConfig(options);
    const registrations = [];
    const loadedSkills = await Promise.all(SKILLS.map(async (skill) => ({
      ...skill,
      path: resolve(HERE, skill.file),
      content: await readFile2(resolve(HERE, skill.file), "utf8")
    })));
    const addSkill = await ctx.skill.transform((editor) => {
      for (const skill of loadedSkills) {
        editor.add({
          id: Skill.ID.make(skill.id),
          name: Skill.Name.make(skill.name),
          description: `Smart Model Orchestrator: ${skill.name.toLowerCase()} guidance`,
          autoinvoke: false,
          path: Skill.Info.fields.path.make(skill.path),
          content: skill.content
        });
      }
    });
    registrations.push(addSkill);
    let addTool;
    try {
      addTool = await ctx.tool.transform((editor) => {
        editor.remove("task");
        editor.remove("subagent");
        editor.add({
          name: "orchestrate_delegate",
          description: "Delegate a research, architecture, review, reasoning, coding, debugging, testing, or routine task to the highest-ranked eligible model. Enforces verified model-quality evidence, billing/quota/data-class policy, a cross-process single local-model slot, and provider concurrency limits. Requires an available subagent.",
          input: {
            type: "object",
            properties: {
              task: { type: "string", enum: TASK_NAMES, description: "Task class used for model quality ranking and billing priority." },
              prompt: { type: "string", minLength: 1, maxLength: 1e5, description: "Complete task instructions for the child subagent." },
              agentID: { type: "string", description: "Optional exact OpenCode subagent ID. Must be mode=subagent." },
              requiredContextTokens: { type: "integer", minimum: 0 },
              requiredOutputTokens: { type: "integer", minimum: 0 },
              requiresStructuredOutput: { type: "boolean" },
              requiresStreaming: { type: "boolean" }
            },
            required: ["task", "prompt"],
            additionalProperties: false
          },
          options: { namespace: "smo", codemode: false },
          execute: async (input, toolContext) => {
            try {
              const caller = unwrap(await ctx.agent.get({ agentID: toolContext.agent }));
              if (caller?.mode === "subagent") {
                throw new Error("Nested delegation is disabled. A subagent must complete its assigned work rather than spawn another subagent.");
              }
              const signal = toolContext.signal;
              if (signal.aborted)
                throw abortError3();
              if (containsPotentialSecret(input.prompt))
                throw new Error("Prompt appears to contain credentials or private-key material. Remove secrets before delegation.");
              const inventory = await buildCandidates(ctx, options);
              const agentsResponse = await ctx.agent.list();
              const agents = unwrap(agentsResponse);
              const agent = selectAgent(agents, input.task, input.agentID);
              const allowMetered = options.allowMetered === true;
              const dataClass = objectOrEmpty(options.dataClassByTask)[input.task] ?? options.defaultDataClass ?? "internal";
              const ranking = rankModels({
                task: input.task,
                candidates: inventory.candidates,
                dataClass,
                requiredContextTokens: input.requiredContextTokens ?? 0,
                requiredOutputTokens: input.requiredOutputTokens ?? 0,
                requiresStructuredOutput: input.requiresStructuredOutput === true,
                requiresStreaming: input.requiresStreaming === true,
                allowMetered
              });
              const selected = ranking.selected;
              if (!selected) {
                const details = ranking.rejected.slice(0, 12).map((item) => `${item.id}: ${item.reasons.join("; ")}`).join(`
`);
                throw new Error(`No model passed the eligibility and quality gates for task '${input.task}'. No delegation started.
${details}`);
              }
              if (selected.billing === BILLING.METERED && allowMetered !== true)
                throw new Error("Metered model rejected by spend policy");
              const chosen = inventory.candidates.find((candidate) => candidate.id === selected.id);
              if (!chosen)
                throw new Error("Selected model disappeared from the inventory snapshot");
              const isLocal = chosen.billing === BILLING.LOCAL && chosen.execution === "local";
              const providerPolicy = objectOrEmpty(options.providerPolicy)[chosen.provider] ?? {};
              const modelPolicy = objectOrEmpty(options.modelPolicy)[chosen.id] ?? {};
              const maxConcurrent = isLocal ? 1 : modelPolicy.maxConcurrent ?? providerPolicy.maxConcurrent ?? 1;
              const purpose = input.task + ":" + chosen.id;
              const lease = isLocal ? await acquireSlot({
                rootDirectory: defaultLeaseRoot(),
                slotPrefix: "local-subagent",
                maxConcurrent: 1,
                signal,
                purpose
              }) : await acquireCloudSlot({
                rootDirectory: defaultLeaseRoot(),
                providerID: chosen.provider,
                providerMax: maxConcurrent,
                globalMax: options.globalCloudConcurrency ?? 4,
                signal,
                purpose
              });
              let childID;
              let abortHandler;
              let promptAttempted = false;
              let completed = false;
              let releaseLease = true;
              try {
                if (signal.aborted)
                  throw abortError3();
                const parentSession = await ctx.session.get({ sessionID: toolContext.sessionID });
                const childPermissions = buildChildPermissions(parentSession.permissions, { isLocal, dataClass });
                const child = await ctx.session.create({
                  parentID: toolContext.sessionID,
                  title: `SMO ${input.task}: ${chosen.modelName}`,
                  agent: agent.id,
                  model: { providerID: chosen.provider, id: chosen.modelID }
                });
                childID = child.id;
                await ctx.session.update({
                  sessionID: childID,
                  permissions: childPermissions
                });
                abortHandler = () => {
                  ctx.session.interrupt({ sessionID: childID, resume: false }).catch(() => {
                    return;
                  });
                };
                signal.addEventListener("abort", abortHandler, { once: true });
                if (signal.aborted)
                  throw abortError3();
                promptAttempted = true;
                await ctx.session.prompt({ sessionID: childID, text: input.prompt });
                await ctx.session.wait({ sessionID: childID });
                if (signal.aborted)
                  throw abortError3();
                const childContext = await ctx.session.context({ sessionID: childID });
                const output = extractAssistantText(childContext);
                completed = true;
                return {
                  content: output || `Child session ${childID} completed. Its transcript is available in the linked child session.`,
                  metadata: {
                    childSessionID: childID,
                    model: chosen.id,
                    billing: chosen.billing,
                    task: input.task,
                    agent: agent.id,
                    qualityScore: selected.taskScore,
                    routingScore: selected.score,
                    localLease: isLocal
                  }
                };
              } finally {
                if (abortHandler)
                  signal.removeEventListener("abort", abortHandler);
                if (childID && !promptAttempted) {
                  await ctx.session.remove({ sessionID: childID }).catch(() => {
                    return;
                  });
                } else if (childID && !completed) {
                  const drained = await drainChildBeforeLeaseRelease(ctx.session, childID);
                  if (!drained) {
                    releaseLease = false;
                    console.error("SMO retained the model-admission lease because child termination could not be confirmed. Owner recovery is required after verifying the child is stopped.");
                  }
                }
                if (releaseLease)
                  await lease.release();
              }
            } catch (cause) {
              throw new ToolError({
                message: cause instanceof Error ? cause.message : String(cause)
              });
            }
          }
        });
      });
    } catch (error) {
      await addSkill.dispose();
      throw error;
    }
    registrations.push(addTool);
    return async () => {
      for (const registration of registrations.reverse())
        await registration.dispose();
    };
  }
});
export {
  src_default as default
};

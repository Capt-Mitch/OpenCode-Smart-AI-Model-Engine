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
  if (options.gatewayRelay !== undefined) {
    const relay = options.gatewayRelay;
    const relayPath = "options.gatewayRelay";
    const allowedRelayKeys = new Set([
      "enabled",
      "upstreamBaseUrl",
      "clientCertificateThumbprint",
      "serverCertificateThumbprint",
      "powershellPath",
      "startupTimeoutMs"
    ]);
    if (!isRecord(relay))
      add(errors, relayPath, "must be an object");
    else {
      for (const key of Object.keys(relay)) {
        if (!allowedRelayKeys.has(key))
          add(errors, relayPath + "." + key, "unsupported gateway relay option");
      }
      if (relay.enabled !== undefined && typeof relay.enabled !== "boolean")
        add(errors, relayPath + ".enabled", "must be boolean");
      if (relay.upstreamBaseUrl !== undefined) {
        let valid = false;
        try {
          const url = new URL(relay.upstreamBaseUrl);
          const octets = url.hostname.split(".").map(Number);
          valid = typeof relay.upstreamBaseUrl === "string" && url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && (url.pathname === "/" || url.pathname === "") && octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127 && url.port === "7443";
        } catch {}
        if (!valid)
          add(errors, relayPath + ".upstreamBaseUrl", "must be a bare HTTPS origin on a 100.64.0.0/10 Tailscale IPv4 address at port 7443");
      }
      for (const key of ["clientCertificateThumbprint", "serverCertificateThumbprint"]) {
        if (relay[key] !== undefined && (typeof relay[key] !== "string" || !/^[a-f0-9]{40}$/i.test(relay[key].replace(/\s/g, ""))))
          add(errors, relayPath + "." + key, "must be a 40-character certificate thumbprint");
      }
      if (relay.powershellPath !== undefined && (typeof relay.powershellPath !== "string" || relay.powershellPath.length === 0 || relay.powershellPath.length > 512))
        add(errors, relayPath + ".powershellPath", "must be a non-empty path no longer than 512 characters");
      if (relay.startupTimeoutMs !== undefined && (!Number.isSafeInteger(relay.startupTimeoutMs) || relay.startupTimeoutMs < 1000 || relay.startupTimeoutMs > 60000))
        add(errors, relayPath + ".startupTimeoutMs", "must be an integer from 1000 to 60000");
      if (relay.enabled === true) {
        for (const key of ["upstreamBaseUrl", "clientCertificateThumbprint", "serverCertificateThumbprint"]) {
          if (relay[key] === undefined)
            add(errors, relayPath + "." + key, "is required when gateway relay is enabled");
        }
      }
    }
  }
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
var SUPPORTED_OPENCODE_VERSION = "2.4.2";
function isSupportedOpenCodeVersion(actual) {
  return typeof actual === "string" && actual === SUPPORTED_OPENCODE_VERSION;
}
function compatibilityMessage(actual) {
  return "Smart Model Orchestrator requires OpenCode " + SUPPORTED_OPENCODE_VERSION + "; detected " + (typeof actual === "string" ? actual : "unknown") + ". Routing remains disabled until this exact host version is reviewed and tested.";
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

// core/model-request-router.mjs
var HEADER_NAMES = Object.freeze({
  relayToken: "X-SMO-Relay-Token",
  leaseID: "X-Jarvis-Lease-ID",
  sessionID: "X-Jarvis-Session-ID",
  fence: "X-Jarvis-Fence",
  capability: "X-Jarvis-Capability"
});
function assertNonEmpty(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    throw new TypeError(name + " must be a non-empty bounded string");
  }
}
function validateLease(lease) {
  if (!lease || lease.status !== "granted")
    throw new Error("A granted remote admission lease is required");
  assertNonEmpty(lease.lease_id, "lease_id");
  assertNonEmpty(lease.capability, "capability");
  if (!Number.isSafeInteger(lease.fence) || lease.fence < 1) {
    throw new TypeError("fence must be a positive safe integer");
  }
}
function createModelRequestRouter() {
  const routes = new Map;
  function register(sessionID, route) {
    assertNonEmpty(sessionID, "sessionID");
    if (routes.has(sessionID))
      throw new Error("A model-request route already exists for this child session");
    if (!route || typeof route !== "object")
      throw new TypeError("route is required");
    assertNonEmpty(route.providerID, "providerID");
    assertNonEmpty(route.modelID, "modelID");
    assertNonEmpty(route.baseURL, "baseURL");
    assertNonEmpty(route.token, "relay token");
    validateLease(route.lease);
    const record = {
      providerID: route.providerID,
      modelID: route.modelID,
      baseURL: route.baseURL,
      token: route.token,
      clientSessionID: sessionID,
      lease: { ...route.lease }
    };
    routes.set(sessionID, record);
    let active = true;
    return Object.freeze({
      updateLease(nextLease) {
        if (!active)
          throw new Error("Cannot update a removed model-request route");
        validateLease(nextLease);
        record.lease = { ...nextLease };
      },
      dispose() {
        if (!active)
          return false;
        active = false;
        return routes.delete(sessionID);
      }
    });
  }
  function apply(event) {
    if (!event || typeof event !== "object")
      throw new TypeError("model.request event is required");
    const route = routes.get(event.sessionID);
    if (!route)
      return false;
    if (event.kind !== "chat") {
      throw new Error("The SMO gateway does not support model request kind '" + String(event.kind) + "'");
    }
    if (event.model?.providerID !== route.providerID || event.model?.id !== route.modelID) {
      throw new Error("Child model identity changed after admission; refusing direct or mismatched routing");
    }
    if (!event.headers || typeof event.headers !== "object" || Array.isArray(event.headers)) {
      throw new Error("OpenCode model.request did not provide a mutable headers object");
    }
    event.baseURL = route.baseURL;
    event.headers[HEADER_NAMES.relayToken] = route.token;
    event.headers[HEADER_NAMES.leaseID] = route.lease.lease_id;
    event.headers[HEADER_NAMES.sessionID] = route.clientSessionID;
    event.headers[HEADER_NAMES.fence] = String(route.lease.fence);
    event.headers[HEADER_NAMES.capability] = route.lease.capability;
    return true;
  }
  return Object.freeze({
    register,
    apply,
    has(sessionID) {
      return routes.has(sessionID);
    },
    get size() {
      return routes.size;
    },
    disposeAll() {
      const count = routes.size;
      routes.clear();
      return count;
    }
  });
}

// core/windows-store-relay-client.mjs
import { randomBytes } from "crypto";
import { spawn as nodeSpawn } from "child_process";
import { mkdtemp, rm as rm2, writeFile as writeFile2 } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createInterface } from "readline";
import { isIP } from "net";
var CONTROL_POSTS = new Set([
  "/v1/smo/admit",
  "/v1/smo/renew",
  "/v1/smo/release",
  "/v1/smo/cancel"
]);
var TICKET_PATH = /^\/v1\/smo\/tickets\/[A-Za-z0-9_-]{16,96}$/;
function validateProductionEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("gatewayRelay.upstreamBaseUrl must be a valid HTTPS origin");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" && url.pathname !== "") {
    throw new TypeError("gatewayRelay upstream must be a bare HTTPS origin");
  }
  if (isIP(url.hostname) !== 4)
    throw new TypeError("gatewayRelay upstream must use the Serenity Tailscale IPv4 address");
  const octets = url.hostname.split(".").map(Number);
  if (octets[0] !== 100 || octets[1] < 64 || octets[1] > 127 || url.port !== "7443") {
    throw new TypeError("gatewayRelay upstream must be a 100.64.0.0/10 Tailscale address on port 7443");
  }
  return url.origin;
}
function validateThumbprint(value, name) {
  if (typeof value !== "string" || !/^[A-Fa-f0-9]{40}$/.test(value.replace(/\s/g, ""))) {
    throw new TypeError(name + " must be a SHA-1 certificate thumbprint");
  }
  return value.replace(/\s/g, "").toUpperCase();
}
function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null)
      return resolve();
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Windows relay did not stop within the shutdown deadline"));
    }, timeoutMs);
    const onExit = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    function cleanup() {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
    }
    child.once("exit", onExit);
    child.once("error", onError);
  });
}
async function startWindowsStoreRelay({
  scriptPath,
  upstreamBaseUrl,
  clientCertificateThumbprint,
  serverCertificateThumbprint,
  powershellPath = "powershell.exe",
  startupTimeoutMs = 15000,
  onTelemetry,
  spawn = nodeSpawn
} = {}) {
  if (process.platform !== "win32")
    throw new Error("The Windows certificate-store relay is available only on Windows");
  if (typeof scriptPath !== "string" || !scriptPath)
    throw new TypeError("relay scriptPath is required");
  const upstream = validateProductionEndpoint(upstreamBaseUrl);
  const clientThumbprint = validateThumbprint(clientCertificateThumbprint, "clientCertificateThumbprint");
  const serverThumbprint = validateThumbprint(serverCertificateThumbprint, "serverCertificateThumbprint");
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1000 || startupTimeoutMs > 60000) {
    throw new TypeError("startupTimeoutMs must be between 1000 and 60000");
  }
  const token = randomBytes(32).toString("base64url");
  const tempDirectory = await mkdtemp(join(tmpdir(), "smo-windows-relay-"));
  const configPath = join(tempDirectory, "relay-config.json");
  await writeFile2(configPath, JSON.stringify({
    upstreamBaseUrl: upstream,
    clientCertificateThumbprint: clientThumbprint,
    serverCertificateThumbprint: serverThumbprint,
    listenPort: 0
  }), { encoding: "utf8", mode: 384 });
  let child;
  let readline;
  let stderrTail = "";
  let localBaseURL;
  let stopped = false;
  try {
    child = spawn(powershellPath, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-ConfigPath",
      configPath
    ], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
    });
    readline = createInterface({ input: child.stdout });
    const startup = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Windows relay startup timed out")), startupTimeoutMs);
      const onExit = (code, signal) => {
        if (!localBaseURL)
          reject(new Error("Windows relay exited before READY (code=" + code + ", signal=" + signal + "): " + stderrTail.slice(-1200)));
      };
      child.on("exit", onExit);
      child.on("error", (error) => {
        if (!localBaseURL)
          reject(error);
      });
      readline.on("line", (line) => {
        if (line.startsWith("READY ")) {
          const port = Number(line.slice(6).trim());
          if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
            reject(new Error("Windows relay returned an invalid loopback port"));
            return;
          }
          localBaseURL = "http://127.0.0.1:" + port + "/v1";
          clearTimeout(timer);
          resolve();
          return;
        }
        if (line.startsWith("TELEMETRY ") && typeof onTelemetry === "function") {
          try {
            onTelemetry(line);
          } catch {}
        }
      });
    });
    child.stdin.write(token + `
`);
    await startup;
  } catch (error) {
    try {
      readline?.close();
    } catch {}
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {}
      try {
        await waitForExit(child, 2000);
      } catch {}
    }
    await rm2(tempDirectory, { recursive: true, force: true });
    throw error;
  }
  const origin = localBaseURL.replace(/\/v1$/, "");
  async function healthCheck() {
    const response = await fetch(origin + "/health", {
      method: "GET",
      headers: { "X-SMO-Relay-Token": token },
      cache: "no-store",
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok)
      throw new Error("Windows relay health check failed: HTTP " + response.status);
    const payload = await response.json();
    if (payload?.ok !== true || payload?.transport !== "mtls" || payload?.listener !== "loopback") {
      throw new Error("Windows relay returned an invalid health response");
    }
    return payload;
  }
  async function requestJson(path, { method, payload, sessionID, signal } = {}) {
    const isPost = CONTROL_POSTS.has(path) && method === "POST";
    const isTicket = method === "GET" && TICKET_PATH.test(path);
    const isGatewayHealth = path === "/v1/smo/health" && method === "GET";
    if (!isPost && !isTicket && !isGatewayHealth)
      throw new TypeError("Unsupported SMO relay control route");
    if (isPost && (!payload || typeof payload !== "object" || Array.isArray(payload))) {
      throw new TypeError("Control request payload must be an object");
    }
    if (isTicket && (typeof sessionID !== "string" || !sessionID)) {
      throw new TypeError("Ticket lookup requires the owning session ID");
    }
    const headers = {
      "X-SMO-Relay-Token": token,
      Accept: "application/json"
    };
    if (isTicket)
      headers["X-Jarvis-Session-ID"] = sessionID;
    if (isPost)
      headers["Content-Type"] = "application/json";
    const response = await fetch(origin + path, {
      method,
      headers,
      body: isPost ? JSON.stringify(payload) : undefined,
      cache: "no-store",
      signal: signal ?? AbortSignal.timeout(1e4)
    });
    if (!response.ok)
      throw new Error("SMO coordinator request failed: HTTP " + response.status);
    return response.json();
  }
  async function gatewayHealth() {
    return requestJson("/v1/smo/health", { method: "GET" });
  }
  async function stop() {
    if (stopped)
      return;
    stopped = true;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.write(`STOP
`);
        child.stdin.end();
        try {
          await waitForExit(child, 5000);
        } catch {
          try {
            child.kill();
          } catch {}
          try {
            await waitForExit(child, 2000);
          } catch {}
        }
      }
    } finally {
      try {
        readline?.close();
      } catch {}
      await rm2(tempDirectory, { recursive: true, force: true });
    }
  }
  return Object.freeze({
    baseURL: localBaseURL,
    token,
    healthCheck,
    requestJson,
    gatewayHealth,
    stop,
    get stopped() {
      return stopped;
    }
  });
}

// core/remote-admission.mjs
import { randomUUID as randomUUID2 } from "crypto";
var DEFAULT_TTL_SECONDS = 90;
var MAX_TTL_SECONDS = 120;
var DEFAULT_QUEUE_WAIT_MS = 6 * 60 * 60 * 1000;
var DEFAULT_POLL_MS = 500;
function abortError3() {
  const error = new Error("Remote admission cancelled");
  error.name = "AbortError";
  return error;
}
function validateGrant(grant) {
  if (!grant || grant.status !== "granted")
    throw new Error("Coordinator did not return a granted lease");
  if (typeof grant.lease_id !== "string" || !grant.lease_id)
    throw new Error("Coordinator grant omitted lease_id");
  if (typeof grant.capability !== "string" || !grant.capability)
    throw new Error("Coordinator grant omitted capability");
  if (!Number.isSafeInteger(grant.fence) || grant.fence < 1)
    throw new Error("Coordinator grant has an invalid fencing token");
  return grant;
}
async function delay2(ms, signal) {
  if (signal?.aborted)
    return;
  await new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    signal?.addEventListener("abort", aborted, { once: true });
  });
}
async function releaseBestEffort(relay, sessionID, grant) {
  try {
    const result = await relay.requestJson("/v1/smo/release", {
      method: "POST",
      payload: {
        session_id: sessionID,
        lease_id: grant.lease_id,
        fence: grant.fence,
        capability: grant.capability
      }
    });
    return result?.released === true;
  } catch {
    return false;
  }
}
async function cancelAndReconcile(relay, sessionID, payload, ticketID) {
  if (ticketID) {
    await relay.requestJson("/v1/smo/cancel", {
      method: "POST",
      payload: { session_id: sessionID, ticket_id: ticketID }
    });
  }
  const current = await relay.requestJson("/v1/smo/admit", {
    method: "POST",
    payload
  });
  if (current?.status === "granted") {
    validateGrant(current);
    const released = await releaseBestEffort(relay, sessionID, current);
    if (!released)
      throw new Error("Admission was granted during cancellation but release could not be confirmed; owner recovery is required");
  } else if (current?.status !== "cancelled" && current?.status !== "queued") {
    throw new Error("Coordinator returned an ambiguous admission state during cancellation");
  }
}
async function acquireRemoteAdmission({
  relay,
  sessionID,
  modelID,
  signal,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  maxWaitMs = DEFAULT_QUEUE_WAIT_MS,
  pollMs = DEFAULT_POLL_MS
} = {}) {
  if (!relay || typeof relay.requestJson !== "function")
    throw new TypeError("An active mTLS relay is required");
  if (typeof sessionID !== "string" || !sessionID)
    throw new TypeError("sessionID is required");
  if (typeof modelID !== "string" || !modelID)
    throw new TypeError("modelID is required");
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 10 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new TypeError("ttlSeconds must be between 10 and 120");
  }
  if (signal?.aborted)
    throw abortError3();
  const payload = {
    session_id: sessionID,
    model_id: modelID,
    idempotency_key: randomUUID2(),
    ttl_seconds: ttlSeconds
  };
  const initial = await relay.requestJson("/v1/smo/admit", {
    method: "POST",
    payload
  });
  if (initial?.status === "granted") {
    const grant = validateGrant(initial);
    if (signal?.aborted) {
      const released = await releaseBestEffort(relay, sessionID, grant);
      if (!released)
        throw new Error("Cancelled admission could not be released; owner recovery is required");
      throw abortError3();
    }
    return grant;
  }
  if (initial?.status !== "queued" || typeof initial.ticket_id !== "string") {
    throw new Error("Coordinator returned an unsupported admission result");
  }
  const ticketID = initial.ticket_id;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await cancelAndReconcile(relay, sessionID, payload, ticketID);
      throw abortError3();
    }
    const ticket = await relay.requestJson("/v1/smo/tickets/" + ticketID, {
      method: "GET",
      sessionID
    });
    if (ticket?.state === "cancelled")
      throw new Error("Coordinator queue ticket was cancelled");
    if (ticket?.state === "granted") {
      const promoted = await relay.requestJson("/v1/smo/admit", {
        method: "POST",
        payload
      });
      if (promoted?.status === "granted") {
        const grant = validateGrant(promoted);
        if (signal?.aborted) {
          const released = await releaseBestEffort(relay, sessionID, grant);
          if (!released)
            throw new Error("Cancelled promoted admission could not be released; owner recovery is required");
          throw abortError3();
        }
        return grant;
      }
      if (promoted?.status !== "queued")
        throw new Error("Promoted queue ticket did not resolve to a lease");
    }
    await delay2(pollMs);
  }
  await cancelAndReconcile(relay, sessionID, payload, ticketID);
  throw new Error("Timed out waiting for the Serenity admission queue; the ticket was cancelled or reconciled");
}
async function renewRemoteAdmission({
  relay,
  sessionID,
  lease,
  ttlSeconds = DEFAULT_TTL_SECONDS
} = {}) {
  validateGrant(lease);
  const renewed = await relay.requestJson("/v1/smo/renew", {
    method: "POST",
    payload: {
      session_id: sessionID,
      lease_id: lease.lease_id,
      fence: lease.fence,
      capability: lease.capability,
      ttl_seconds: ttlSeconds
    }
  });
  return validateGrant(renewed);
}
async function releaseRemoteAdmission({ relay, sessionID, lease } = {}) {
  validateGrant(lease);
  const result = await relay.requestJson("/v1/smo/release", {
    method: "POST",
    payload: {
      session_id: sessionID,
      lease_id: lease.lease_id,
      fence: lease.fence,
      capability: lease.capability
    }
  });
  if (result?.released !== true)
    throw new Error("Coordinator did not confirm lease release");
  return result;
}
function startRemoteLeaseRenewal({
  relay,
  sessionID,
  initialLease,
  updateLease,
  onFailure,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  renewEveryMs = 30000
} = {}) {
  validateGrant(initialLease);
  if (!Number.isSafeInteger(renewEveryMs) || renewEveryMs < 1 || renewEveryMs >= ttlSeconds * 1000) {
    throw new TypeError("renewEveryMs must be positive and shorter than the lease TTL");
  }
  const controller = new AbortController;
  let currentLease = initialLease;
  let failure;
  const done = (async () => {
    while (!controller.signal.aborted) {
      try {
        await delay2(renewEveryMs, controller.signal);
      } catch {
        return;
      }
      if (controller.signal.aborted)
        return;
      try {
        const renewed = await renewRemoteAdmission({
          relay,
          sessionID,
          lease: currentLease,
          ttlSeconds
        });
        currentLease = renewed;
        if (typeof updateLease === "function")
          updateLease(renewed);
      } catch (error) {
        failure = error;
        try {
          if (typeof onFailure === "function")
            await onFailure(error);
        } catch {}
        return;
      }
    }
  })();
  return Object.freeze({
    stop: async () => {
      controller.abort();
      await done;
    },
    get lease() {
      return currentLease;
    },
    get failure() {
      return failure;
    }
  });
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
function abortError4() {
  const error = new Error("Delegation cancelled");
  error.name = "AbortError";
  return error;
}
async function delay3(ms, signal) {
  if (signal?.aborted)
    throw abortError4();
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
      reject(abortError4());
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
      throw abortError4();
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
    await delay3(750, signal);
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
    const modelRequestRouter = createModelRequestRouter();
    const retainedConcurrencyLeases = new Map;
    const modelRequestHookAvailable = typeof ctx.session?.hook === "function";
    let windowsRelay;
    let modelRequestHookRegistration;
    let addTool;
    try {
      const relayOptions = objectOrEmpty(options.gatewayRelay);
      if (relayOptions.enabled === true && modelRequestHookAvailable) {
        try {
          windowsRelay = await startWindowsStoreRelay({
            scriptPath: resolve(HERE, "../relay/windows-store-mtls-relay.ps1"),
            upstreamBaseUrl: String(relayOptions.upstreamBaseUrl ?? ""),
            clientCertificateThumbprint: String(relayOptions.clientCertificateThumbprint ?? ""),
            serverCertificateThumbprint: String(relayOptions.serverCertificateThumbprint ?? ""),
            powershellPath: typeof relayOptions.powershellPath === "string" ? relayOptions.powershellPath : undefined,
            startupTimeoutMs: Number(relayOptions.startupTimeoutMs ?? 15000),
            onTelemetry: (line) => console.info("[SMO relay] " + line)
          });
          await windowsRelay.healthCheck();
          const gatewayHealth = await windowsRelay.gatewayHealth();
          if (gatewayHealth?.service_operational !== true || gatewayHealth?.direct_strata_bypass_blocked !== true || gatewayHealth?.production_ready !== true) {
            throw new Error("Serenity gateway health did not prove production readiness and direct-Strata bypass prevention");
          }
        } catch (error) {
          try {
            await windowsRelay?.stop();
          } catch {}
          windowsRelay = undefined;
          console.error("SMO mTLS gateway unavailable; local models are excluded and direct Strata fallback is prohibited: " + (error instanceof Error ? error.message : String(error)));
        }
      }
      if (modelRequestHookAvailable) {
        modelRequestHookRegistration = await ctx.session.hook("model.request", (event) => {
          modelRequestRouter.apply(event);
        });
      } else {
        console.warn("OpenCode model.request hook is unavailable in this host context; local model delegation is disabled.");
      }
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
                throw abortError4();
              if (containsPotentialSecret(input.prompt))
                throw new Error("Prompt appears to contain credentials or private-key material. Remove secrets before delegation.");
              const inventory = await buildCandidates(ctx, options);
              const agentsResponse = await ctx.agent.list();
              const agents = unwrap(agentsResponse);
              const agent = selectAgent(agents, input.task, input.agentID);
              const allowMetered = options.allowMetered === true;
              const dataClass = objectOrEmpty(options.dataClassByTask)[input.task] ?? options.defaultDataClass ?? "internal";
              const eligibleCandidates = inventory.candidates.filter((candidate) => {
                const localCandidate = candidate.billing === BILLING.LOCAL && candidate.execution === "local";
                return !localCandidate || Boolean(windowsRelay && modelRequestHookAvailable);
              });
              const ranking = rankModels({
                task: input.task,
                candidates: eligibleCandidates,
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
              if (isLocal && (!windowsRelay || !modelRequestHookAvailable)) {
                throw new Error("Local model delegation blocked: the Serenity mTLS gateway is not ready. Direct Strata access is never used as a fallback.");
              }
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
              let remoteLease;
              let routeRegistration;
              let renewal;
              let promptAttempted = false;
              let completed = false;
              try {
                if (signal.aborted)
                  throw abortError4();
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
                if (isLocal) {
                  remoteLease = await acquireRemoteAdmission({
                    relay: windowsRelay,
                    sessionID: childID,
                    modelID: chosen.modelID,
                    signal,
                    ttlSeconds: 90
                  });
                  routeRegistration = modelRequestRouter.register(childID, {
                    providerID: chosen.provider,
                    modelID: chosen.modelID,
                    baseURL: windowsRelay.baseURL,
                    token: windowsRelay.token,
                    lease: remoteLease
                  });
                  renewal = startRemoteLeaseRenewal({
                    relay: windowsRelay,
                    sessionID: childID,
                    initialLease: remoteLease,
                    ttlSeconds: 90,
                    renewEveryMs: 30000,
                    updateLease: (nextLease) => routeRegistration.updateLease(nextLease),
                    onFailure: async (error) => {
                      console.error("SMO remote admission renewal failed; interrupting the child: " + (error instanceof Error ? error.message : String(error)));
                      await ctx.session.interrupt({ sessionID: childID, resume: false }).catch(() => {
                        return;
                      });
                    }
                  });
                }
                abortHandler = () => {
                  ctx.session.interrupt({ sessionID: childID, resume: false }).catch(() => {
                    return;
                  });
                };
                signal.addEventListener("abort", abortHandler, { once: true });
                if (signal.aborted)
                  throw abortError4();
                promptAttempted = true;
                await ctx.session.prompt({ sessionID: childID, text: input.prompt });
                await ctx.session.wait({ sessionID: childID });
                if (signal.aborted)
                  throw abortError4();
                if (renewal?.failure) {
                  throw new Error("Remote admission renewal failed; child output is not accepted as a successful delegated result");
                }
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
                    retainedConcurrencyLeases.set(childID, {
                      lease,
                      remoteLease,
                      routeRegistration,
                      renewal
                    });
                    throw new Error("Child termination is unconfirmed; local and remote admission retained. Owner recovery is required.");
                  }
                }
                if (renewal)
                  await renewal.stop();
                if (routeRegistration)
                  routeRegistration.dispose();
                if (remoteLease && childID) {
                  const finalLease = renewal?.lease ?? remoteLease;
                  try {
                    await releaseRemoteAdmission({
                      relay: windowsRelay,
                      sessionID: childID,
                      lease: finalLease
                    });
                  } catch (error) {
                    retainedConcurrencyLeases.set(childID, { lease, remoteLease: finalLease });
                    throw new Error("Child is stopped but Serenity lease release was not confirmed; local slot retained. Owner recovery is required: " + (error instanceof Error ? error.message : String(error)));
                  }
                }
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
      await modelRequestHookRegistration?.dispose?.();
      await addSkill.dispose();
      try {
        await windowsRelay?.stop();
      } catch {}
      throw error;
    }
    registrations.push(addTool);
    return async () => {
      await addTool.dispose();
      if (modelRequestRouter.size > 0) {
        await addSkill.dispose();
        console.error("SMO cleanup retained the model.request safety hook and mTLS relay because one or more admitted child sessions have not been confirmed drained.");
        return;
      }
      await modelRequestHookRegistration?.dispose?.();
      await addSkill.dispose();
      await windowsRelay?.stop();
    };
  }
});
export {
  src_default as default
};

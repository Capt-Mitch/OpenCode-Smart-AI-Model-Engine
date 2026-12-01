const BILLING = new Set(["included_subscription", "free", "local", "metered"]);
const EXECUTION = new Set(["cloud", "local"]);
const DATA = new Set(["public", "internal", "confidential", "secret"]);
const TASKS = new Set(["research", "architecture", "review", "reasoning", "coding", "debugging", "testing", "routine"]);
const SENSITIVE_KEY = /(api.?key|access.?token|refresh.?token|password|secret|private.?key|credential)/i;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function add(errors, path, message) {
  errors.push({ path, message });
}
function inspectNoSecrets(value, path, errors) {
  if (!isRecord(value) && !Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path ? `${path}.${key}` : key;
    if (SENSITIVE_KEY.test(key)) add(errors, childPath, "secrets and credentials must never be stored in plugin options");
    if (isRecord(child) || Array.isArray(child)) inspectNoSecrets(child, childPath, errors);
  }
}
function validatePolicyEntry(entry, path, errors) {
  if (!isRecord(entry)) { add(errors, path, "must be an object"); return; }
  if (entry.billing !== undefined && !BILLING.has(entry.billing))
    add(errors, `${path}.billing`, "unsupported billing class");
  if (entry.execution !== undefined && !EXECUTION.has(entry.execution))
    add(errors, `${path}.execution`, "must be cloud or local");
  if (entry.billing === "local" && entry.execution !== "local")
    add(errors, path, "local billing requires local execution");
  if (entry.billing && entry.billing !== "local" && entry.execution === "local")
    add(errors, path, "cloud billing classes cannot use local execution");
  if (entry.availability !== undefined && !["available", "unknown", "unavailable"].includes(entry.availability))
    add(errors, `${path}.availability`, "unsupported availability state");
  if (entry.allowedDataClasses !== undefined &&
      (!Array.isArray(entry.allowedDataClasses) || entry.allowedDataClasses.some((item) => !DATA.has(item))))
    add(errors, `${path}.allowedDataClasses`, "must contain only recognized data classes");
  if (entry.paidOverageRisk !== undefined && typeof entry.paidOverageRisk !== "boolean")
    add(errors, path + ".paidOverageRisk", "must be boolean");
  if (entry.noPaidOverageConfirmed !== undefined && typeof entry.noPaidOverageConfirmed !== "boolean")
    add(errors, path + ".noPaidOverageConfirmed", "must be boolean");
  if (entry.providerPriority !== undefined && (!Number.isSafeInteger(entry.providerPriority) || entry.providerPriority < 0 || entry.providerPriority > 100))
    add(errors, path + ".providerPriority", "must be an integer from 0 to 100");
  if (entry.allowedTasks !== undefined && (
    !Array.isArray(entry.allowedTasks) ||
    entry.allowedTasks.length === 0 ||
    new Set(entry.allowedTasks).size !== entry.allowedTasks.length ||
    entry.allowedTasks.some((task) => !TASKS.has(task))
  )) add(errors, path + ".allowedTasks", "must be a non-empty unique list of supported task names");  if (entry.maxConcurrent !== undefined &&
      (!Number.isSafeInteger(entry.maxConcurrent) || entry.maxConcurrent < 1 || entry.maxConcurrent > 32))
    add(errors, `${path}.maxConcurrent`, "must be an integer from 1 to 32");
  if (entry.verifiedCapabilities !== undefined) {
    if (!isRecord(entry.verifiedCapabilities)) add(errors, `${path}.verifiedCapabilities`, "must be an object");
    else for (const key of ["tools", "structuredOutput", "streaming"]) {
      if (entry.verifiedCapabilities[key] !== undefined && typeof entry.verifiedCapabilities[key] !== "boolean")
        add(errors, `${path}.verifiedCapabilities.${key}`, "must be boolean");
    }
  }
  if (entry.quota !== undefined) {
    const quota = entry.quota;
    if (!isRecord(quota)) add(errors, `${path}.quota`, "must be an object");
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
export function validateRoutingConfig(options = {}) {
  const errors = [];
  if (!isRecord(options)) return [{ path: "options", message: "must be an object" }];
  inspectNoSecrets(options, "options", errors);
  for (const key of ["providerPolicy", "modelPolicy"]) {
    const map = options[key];
    if (map === undefined) continue;
    if (!isRecord(map)) { add(errors, `options.${key}`, "must be an object keyed by provider or provider/model ID"); continue; }
    for (const [id, entry] of Object.entries(map)) {
      if (!id || id.includes("..") || id.includes("\\") || id.startsWith("/"))
        add(errors, `options.${key}.${id}`, "invalid provider/model key");
      validatePolicyEntry(entry, `options.${key}.${id}`, errors);
    }
  }
  if (options.defaultDataClass !== undefined && !DATA.has(options.defaultDataClass))
    add(errors, "options.defaultDataClass", "must be a recognized data class");
  if (options.dataClassByTask !== undefined) {
    if (!isRecord(options.dataClassByTask)) add(errors, "options.dataClassByTask", "must be an object keyed by task");
    else for (const [task, dataClass] of Object.entries(options.dataClassByTask)) {
      if (!TASKS.has(task)) add(errors, "options.dataClassByTask." + task, "unsupported task");
      if (!DATA.has(dataClass)) add(errors, "options.dataClassByTask." + task, "must be a recognized data class");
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
      "enabled", "upstreamBaseUrl", "clientCertificateThumbprint",
      "serverCertificateThumbprint", "powershellPath", "startupTimeoutMs",
    ]);
    if (!isRecord(relay)) add(errors, relayPath, "must be an object");
    else {
      for (const key of Object.keys(relay)) {
        if (!allowedRelayKeys.has(key)) add(errors, relayPath + "." + key, "unsupported gateway relay option");
      }
      if (relay.enabled !== undefined && typeof relay.enabled !== "boolean")
        add(errors, relayPath + ".enabled", "must be boolean");
      if (relay.upstreamBaseUrl !== undefined) {
        let valid = false;
        try {
          const url = new URL(relay.upstreamBaseUrl);
          const octets = url.hostname.split(".").map(Number);
          valid = typeof relay.upstreamBaseUrl === "string" &&
            url.protocol === "https:" && !url.username && !url.password &&
            !url.search && !url.hash && (url.pathname === "/" || url.pathname === "") &&
            octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) &&
            octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127 && url.port === "7443";
        } catch {}
        if (!valid) add(errors, relayPath + ".upstreamBaseUrl", "must be a bare HTTPS origin on a 100.64.0.0/10 Tailscale IPv4 address at port 7443");
      }
      for (const key of ["clientCertificateThumbprint", "serverCertificateThumbprint"]) {
        if (relay[key] !== undefined && (typeof relay[key] !== "string" || !/^[a-f0-9]{40}$/i.test(relay[key].replace(/\s/g, ""))))
          add(errors, relayPath + "." + key, "must be a 40-character certificate thumbprint");
      }
      if (relay.powershellPath !== undefined &&
          (typeof relay.powershellPath !== "string" || relay.powershellPath.length === 0 || relay.powershellPath.length > 512))
        add(errors, relayPath + ".powershellPath", "must be a non-empty path no longer than 512 characters");
      if (relay.startupTimeoutMs !== undefined &&
          (!Number.isSafeInteger(relay.startupTimeoutMs) || relay.startupTimeoutMs < 1000 || relay.startupTimeoutMs > 60000))
        add(errors, relayPath + ".startupTimeoutMs", "must be an integer from 1000 to 60000");
      if (relay.enabled === true) {
        for (const key of ["upstreamBaseUrl", "clientCertificateThumbprint", "serverCertificateThumbprint"]) {
          if (relay[key] === undefined) add(errors, relayPath + "." + key, "is required when gateway relay is enabled");
        }
      }
    }
  }
  const evaluations = options.evaluations;
  if (evaluations !== undefined) {
    if (!isRecord(evaluations)) add(errors, "options.evaluations", "must be an object keyed by provider/model ID");
    else for (const [id, evaluation] of Object.entries(evaluations)) {
      const path = `options.evaluations.${id}`;
      if (!isRecord(evaluation)) { add(errors, path, "must be an object"); continue; }
      if (!isRecord(evaluation.taskScores)) add(errors, `${path}.taskScores`, "must be an object");
      else for (const [task, score] of Object.entries(evaluation.taskScores)) {
        if (!TASKS.has(task) || !Number.isFinite(score) || score < 0 || score > 1)
          add(errors, `${path}.taskScores.${task}`, "must be a supported task score in the range 0..1");
      }
      if (evaluation.qualityEvidence !== undefined) {
        const evidence = evaluation.qualityEvidence;
        if (!isRecord(evidence)) add(errors, `${path}.qualityEvidence`, "must be an object");
        else {
          if (evidence.status !== "verified") add(errors, `${path}.qualityEvidence.status`, "must be verified");
          if (typeof evidence.modelRevision !== "string" || !evidence.modelRevision)
            add(errors, `${path}.qualityEvidence.modelRevision`, "must bind evidence to an exact model revision");
          if (!isRecord(evidence.taskSampleCounts))
            add(errors, path + ".qualityEvidence.taskSampleCounts", "must provide per-task sample counts");
          else for (const task of evidence.tasks ?? []) {
            if (!Number.isSafeInteger(evidence.taskSampleCounts[task]) || evidence.taskSampleCounts[task] < 12)
            add(errors, path + ".qualityEvidence.taskSampleCounts." + task, "each claimed task requires at least 12 samples");
          }
          if (!Number.isSafeInteger(evidence.sampleCount) || evidence.sampleCount < 12)
            add(errors, `${path}.qualityEvidence.sampleCount`, "must be at least 12");
          if (!/^[a-f0-9]{64}$/i.test(evidence.artifactSha256 ?? ""))
            add(errors, `${path}.qualityEvidence.artifactSha256`, "must be a SHA-256 digest");
          if (!Array.isArray(evidence.tasks) || evidence.tasks.some((task) => !TASKS.has(task)))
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
      if (!isRecord(health)) { add(errors, path, "must be an object"); continue; }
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
export function assertRoutingConfig(options) {
  const errors = validateRoutingConfig(options);
  if (errors.length) {
    const summary = errors.map((error) => `${error.path}: ${error.message}`).join("\n");
    throw new TypeError(`Invalid Smart Model Orchestrator configuration:\n${summary}`);
  }
  return true;
}

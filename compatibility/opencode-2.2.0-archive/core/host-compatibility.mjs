export const SUPPORTED_OPENCODE_VERSION = "2.2.0";

export function isSupportedOpenCodeVersion(actual) {
  return typeof actual === "string" && actual === SUPPORTED_OPENCODE_VERSION;
}

export function compatibilityMessage(actual) {
  return "Smart Model Orchestrator requires OpenCode " + SUPPORTED_OPENCODE_VERSION +
    "; detected " + (typeof actual === "string" ? actual : "unknown") +
    ". Routing remains disabled until this exact host version is reviewed and tested.";
}

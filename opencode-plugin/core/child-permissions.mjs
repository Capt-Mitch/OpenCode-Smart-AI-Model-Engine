const SECRET_PATTERNS = Object.freeze([
  "*.env", "*.env.*", "*.pem", "*.key", "*.p12", "*.pfx",
  "id_rsa*", "id_ed25519*", "*credentials*", "*secrets*",
]);
const FILE_ACTIONS = Object.freeze(["read", "edit", "write", "apply_patch", "glob", "grep"]);
export const SECRET_DENY_RULES = Object.freeze(
  SECRET_PATTERNS.flatMap((resource) =>
    FILE_ACTIONS.map((action) => Object.freeze({ action, resource, effect: "deny" })),
  ),
);

/**
 * Preserve the parent session's explicit rules, then append stricter child
 * rules. Session-specific rules are evaluated after agent defaults by
 * OpenCode, so these final denies prevent a public cloud child from inheriting
 * broad local-file/tool access.
 */
export function buildChildPermissions(parentPermissions, { isLocal, dataClass }) {
  if (parentPermissions !== undefined && !Array.isArray(parentPermissions))
    throw new TypeError("parent session permissions must be an array");
  if (typeof isLocal !== "boolean") throw new TypeError("isLocal must be boolean");
  if (!["public", "internal", "confidential", "secret"].includes(dataClass))
    throw new TypeError("invalid owner-assigned data class");

  const inherited = (parentPermissions ?? []).map((rule) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule))
      throw new TypeError("parent permission rule is malformed");
    return { ...rule };
  });
  const result = [...inherited, ...SECRET_DENY_RULES.map((rule) => ({ ...rule }))];

  if (!isLocal && dataClass === "public") {
    // Public-only cloud children must not read local files, run commands, or
    // call inherited MCP/connectors. Parent agents can gather public sources
    // before delegation; the child only receives the explicitly supplied
    // public prompt and cannot retrieve private workspace content itself.
    result.push({ action: "*", resource: "*", effect: "deny" });
  } else if (!isLocal) {
    result.push({ action: "bash", resource: "*", effect: "ask" });
  }
  return result;
}

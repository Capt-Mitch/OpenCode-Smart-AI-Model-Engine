const PATTERNS = Object.freeze([
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)\s*[:=]\s*["']?[^"' \r\n]{8,}/i,
]);

/**
 * Conservative tripwire, not a complete secret detector. False positives are
 * acceptable; false negatives remain possible. Never use this as the only
 * protection for secret material.
 */
export function containsPotentialSecret(value) {
  if (typeof value !== "string") throw new TypeError("secret scan input must be a string");
  return PATTERNS.some((pattern) => pattern.test(value));
}

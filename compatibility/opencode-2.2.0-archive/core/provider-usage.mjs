function validMeter(meter) {
  return meter && typeof meter === "object" &&
    ["ok", "rate-limited"].includes(meter.status) &&
    Number.isInteger(meter.percent) && meter.percent >= 0 && meter.percent <= 100 &&
    typeof meter.resetsAt === "string" && Number.isFinite(Date.parse(meter.resetsAt));
}

/**
 * Parse the documented OpenCode Go workspace usage response. This is a pure
 * parser only; it never reads credentials or performs a network request.
 */
export function parseOpenCodeGoUsage(payload, observedAt = new Date().toISOString()) {
  const meters = payload?.usage;
  const names = ["rolling", "weekly", "monthly"];
  if (!meters || !names.every((name) => validMeter(meters[name])) ||
      !Number.isFinite(Date.parse(observedAt))) {
    return Object.freeze({ status: "unknown", observedAt, reason: "malformed-or-incomplete-usage" });
  }
  const normalized = Object.fromEntries(names.map((name) => [name, Object.freeze({
    status: meters[name].status,
    percent: meters[name].percent,
    resetsAt: new Date(meters[name].resetsAt).toISOString(),
  })]));
  const exhausted = names.filter((name) =>
    normalized[name].status === "rate-limited" || normalized[name].percent >= 100,
  );
  if (exhausted.length) {
    const resetAt = exhausted
      .map((name) => Date.parse(normalized[name].resetsAt))
      .sort((a, b) => b - a)[0];
    return Object.freeze({
      status: "exhausted",
      observedAt: new Date(observedAt).toISOString(),
      resetAt: new Date(resetAt).toISOString(),
      exhaustedMeters: exhausted,
      meters: Object.freeze(normalized),
    });
  }
  return Object.freeze({
    status: "available",
    observedAt: new Date(observedAt).toISOString(),
    remainingPercent: 100 - Math.max(...names.map((name) => normalized[name].percent)),
    meters: Object.freeze(normalized),
  });
}

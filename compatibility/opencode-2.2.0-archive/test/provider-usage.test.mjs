import test from "node:test";
import assert from "node:assert/strict";
import { parseOpenCodeGoUsage } from "../core/provider-usage.mjs";

const now = "2026-11-30T12:00:00.000Z";
const usage = (overrides = {}) => ({
  usage: {
    rolling: { status: "ok", percent: 20, resetsAt: "2026-11-30T15:00:00.000Z" },
    weekly: { status: "ok", percent: 40, resetsAt: "2026-12-07T00:00:00.000Z" },
    monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
    ...overrides,
  },
});

test("parses all three Go usage meters and computes conservative remaining percent", () => {
  const result = parseOpenCodeGoUsage(usage(), now);
  assert.equal(result.status, "available");
  assert.equal(result.remainingPercent, 50);
  assert.equal(result.meters.weekly.percent, 40);
});
test("any exhausted Go meter blocks the whole shared subscription pool", () => {
  const result = parseOpenCodeGoUsage(usage({
    rolling: { status: "ok", percent: 20, resetsAt: "2026-11-30T15:00:00.000Z" },
    weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-07T00:00:00.000Z" },
    monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
  }), now);
  assert.equal(result.status, "exhausted");
  assert.deepEqual(result.exhaustedMeters, ["weekly"]);
  assert.equal(result.resetAt, "2026-12-07T00:00:00.000Z");
});
test("if multiple meters are exhausted, all must have reset before the pool is considered available", () => {
  const result = parseOpenCodeGoUsage(usage({
    rolling: { status: "rate-limited", percent: 100, resetsAt: "2026-11-30T15:00:00.000Z" },
    weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-07T00:00:00.000Z" },
    monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
  }), now);
  assert.equal(result.resetAt, "2026-12-07T00:00:00.000Z");
});
test("malformed or incomplete usage remains unknown, never assumed available", () => {
  assert.equal(parseOpenCodeGoUsage({}, now).status, "unknown");
  assert.equal(parseOpenCodeGoUsage(usage({ weekly: { status: "ok", percent: 120, resetsAt: now } }), now).status, "unknown");
});

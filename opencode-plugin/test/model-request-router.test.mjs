import test from "node:test";
import assert from "node:assert/strict";
import { createModelRequestRouter } from "../core/model-request-router.mjs";

const grant = {
  status: "granted",
  lease_id: "lease-opaque-123",
  fence: 41,
  capability: "c".repeat(64),
};

function route(overrides = {}) {
  return {
    providerID: "strata",
    modelID: "qwen3.8-flash-next-q2_0",
    baseURL: "http://127.0.0.1:49152/v1",
    token: "relay-token-never-log",
    lease: grant,
    ...overrides,
  };
}

function event(overrides = {}) {
  return {
    sessionID: "child-session-001",
    agent: "code",
    model: { providerID: "strata", id: "qwen3.8-flash-next-q2_0" },
    kind: "chat",
    baseURL: "http://direct-strata.invalid/v1",
    headers: { "Content-Type": "application/json" },
    ...overrides,
  };
}

test("routes only the admitted child session through the loopback relay", () => {
  const router = createModelRequestRouter();
  const registration = router.register("child-session-001", route());
  const request = event();

  assert.equal(router.apply(request), true);
  assert.equal(request.baseURL, "http://127.0.0.1:49152/v1");
  assert.equal(request.headers["X-SMO-Relay-Token"], "relay-token-never-log");
  assert.equal(request.headers["X-Jarvis-Lease-ID"], grant.lease_id);
  assert.equal(request.headers["X-Jarvis-Session-ID"], "child-session-001");
  assert.equal(request.headers["X-Jarvis-Fence"], "41");
  assert.equal(request.headers["X-Jarvis-Capability"], grant.capability);
  assert.equal(router.size, 1);
  registration.dispose();
  assert.equal(router.size, 0);
});

test("leaves every unrelated OpenCode model request untouched", () => {
  const router = createModelRequestRouter();
  router.register("child-session-001", route());
  const request = event({ sessionID: "unrelated-session" });
  const before = structuredClone(request);

  assert.equal(router.apply(request), false);
  assert.deepEqual(request, before);
});

test("fails closed if the admitted session changes provider or model", () => {
  const router = createModelRequestRouter();
  router.register("child-session-001", route());
  assert.throws(
    () => router.apply(event({ model: { providerID: "other", id: "other-model" } })),
    /identity changed after admission/,
  );
});

test("rejects unsupported request kinds instead of sending them direct", () => {
  const router = createModelRequestRouter();
  router.register("child-session-001", route());
  assert.throws(
    () => router.apply(event({ kind: "embedding" })),
    /does not support model request kind/,
  );
});

test("uses the rotated capability after an authoritative lease renewal", () => {
  const router = createModelRequestRouter();
  const registration = router.register("child-session-001", route());
  const renewed = {
    ...grant,
    capability: "d".repeat(64),
  };
  registration.updateLease(renewed);
  const request = event();

  assert.equal(router.apply(request), true);
  assert.equal(request.headers["X-Jarvis-Capability"], renewed.capability);
  assert.equal(request.headers["X-Jarvis-Fence"], "41");
});

test("prevents duplicate route ownership and removes only its own registration", () => {
  const router = createModelRequestRouter();
  const first = router.register("child-session-001", route());
  assert.throws(() => router.register("child-session-001", route()), /already exists/);
  assert.equal(first.dispose(), true);
  assert.equal(first.dispose(), false);
  assert.equal(router.has("child-session-001"), false);
});

test("disposeAll clears every active route", () => {
  const router = createModelRequestRouter();
  router.register("child-session-001", route());
  router.register("child-session-002", route({ modelID: "another-model" }));
  assert.equal(router.disposeAll(), 2);
  assert.equal(router.size, 0);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  acquireRemoteAdmission,
  renewRemoteAdmission,
  releaseRemoteAdmission,
  startRemoteLeaseRenewal,
} from "../core/remote-admission.mjs";

const grant = {
  status: "granted",
  lease_id: "lease-opaque-1",
  fence: 7,
  capability: "a".repeat(64),
};
const sessionID = "child-session-remote-001";
const modelID = "qwen3.8-flash-next-q2_0";

test("acquires an immediate grant and sends bounded idempotent admission", async () => {
  let seen;
  const relay = {
    async requestJson(path, options) {
      assert.equal(path, "/v1/smo/admit");
      seen = options.payload;
      return grant;
    },
  };
  const result = await acquireRemoteAdmission({ relay, sessionID, modelID });
  assert.deepEqual(result, grant);
  assert.equal(seen.session_id, sessionID);
  assert.equal(seen.model_id, modelID);
  assert.equal(seen.ttl_seconds, 90);
  assert.match(seen.idempotency_key, /^[0-9a-f-]{36}$/);
});

test("waits for a queued ticket and retrieves its atomically promoted lease", async () => {
  let admitCount = 0;
  let ticketCount = 0;
  const keys = [];
  const relay = {
    async requestJson(path, options) {
      if (path === "/v1/smo/admit") {
        admitCount++;
        keys.push(options.payload.idempotency_key);
        return admitCount === 1
          ? { status: "queued", ticket_id: "ticket_abcdefghijklmnop" }
          : grant;
      }
      if (path === "/v1/smo/tickets/ticket_abcdefghijklmnop") {
        ticketCount++;
        assert.equal(options.sessionID, sessionID);
        return { state: ticketCount === 1 ? "queued" : "granted" };
      }
      throw new Error("unexpected route " + path);
    },
  };
  const result = await acquireRemoteAdmission({ relay, sessionID, modelID, pollMs: 1, maxWaitMs: 1000 });
  assert.deepEqual(result, grant);
  assert.equal(admitCount, 2);
  assert.equal(ticketCount, 2);
  assert.equal(keys[0], keys[1]);
});

test("reconciles a grant committed while the caller aborts admission", async () => {
  const controller = new AbortController();
  const calls = [];
  const relay = {
    async requestJson(path) {
      calls.push(path);
      if (path === "/v1/smo/admit") {
        controller.abort();
        return grant;
      }
      if (path === "/v1/smo/release") return { released: true };
      throw new Error("unexpected route " + path);
    },
  };
  await assert.rejects(
    acquireRemoteAdmission({ relay, sessionID, modelID, signal: controller.signal }),
    { name: "AbortError" },
  );
  assert.deepEqual(calls, ["/v1/smo/admit", "/v1/smo/release"]);
});

test("cancels a queued ticket and reconciles its idempotency result on abort", async () => {
  const controller = new AbortController();
  let admitCount = 0;
  let cancelled = false;
  const relay = {
    async requestJson(path, options) {
      if (path === "/v1/smo/admit") {
        admitCount++;
        return admitCount === 1
          ? { status: "queued", ticket_id: "ticket_abcdefghijklmnop" }
          : { status: "cancelled" };
      }
      if (path === "/v1/smo/tickets/ticket_abcdefghijklmnop") {
        controller.abort();
        return { state: "queued" };
      }
      if (path === "/v1/smo/cancel") {
        cancelled = options.payload.ticket_id === "ticket_abcdefghijklmnop";
        return { cancelled: true };
      }
      throw new Error("unexpected route " + path);
    },
  };
  await assert.rejects(
    acquireRemoteAdmission({ relay, sessionID, modelID, signal: controller.signal, pollMs: 1 }),
    { name: "AbortError" },
  );
  assert.equal(cancelled, true);
  assert.equal(admitCount, 2);
});

test("renews with the current capability and requires a positive release result", async () => {
  const next = { ...grant, capability: "b".repeat(64) };
  const relay = {
    async requestJson(path, options) {
      if (path === "/v1/smo/renew") {
        assert.equal(options.payload.capability, grant.capability);
        return next;
      }
      if (path === "/v1/smo/release") return { released: true };
      throw new Error("unexpected route " + path);
    },
  };
  const renewed = await renewRemoteAdmission({ relay, sessionID, lease: grant });
  assert.equal(renewed.capability, next.capability);
  assert.equal((await releaseRemoteAdmission({ relay, sessionID, lease: renewed })).released, true);
});

test("renewal heartbeat rotates the route capability and stops promptly", async () => {
  let updated;
  const next = { ...grant, capability: "d".repeat(64) };
  const relay = {
    async requestJson(path) {
      assert.equal(path, "/v1/smo/renew");
      return next;
    },
  };
  const heartbeat = startRemoteLeaseRenewal({
    relay,
    sessionID,
    initialLease: grant,
    updateLease: (lease) => { updated = lease; },
    renewEveryMs: 10,
  });
  await new Promise((resolve) => setTimeout(resolve, 35));
  await heartbeat.stop();
  assert.equal(updated.capability, next.capability);
  assert.equal(heartbeat.failure, undefined);
});

test("retains a failed heartbeat as an explicit error instead of silently continuing", async () => {
  let failed;
  const relay = {
    async requestJson() { throw new Error("coordinator unavailable"); },
  };
  const heartbeat = startRemoteLeaseRenewal({
    relay,
    sessionID,
    initialLease: grant,
    onFailure: (error) => { failed = error; },
    renewEveryMs: 10,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await heartbeat.stop();
  assert.match(String(failed), /coordinator unavailable/);
  assert.match(String(heartbeat.failure), /coordinator unavailable/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { drainChildBeforeLeaseRelease } from "../core/child-drain.mjs";

test("returns drained only after host wait confirms child terminal state", async () => {
  const calls = [];
  const session = {
    interrupt: async (args) => calls.push(["interrupt", args]),
    wait: async (args) => calls.push(["wait", args]),
  };
  assert.equal(await drainChildBeforeLeaseRelease(session, "child-1"), true);
  assert.deepEqual(calls.map((x) => x[0]), ["interrupt", "wait"]);
});
test("retains admission when wait fails even if interrupt was requested", async () => {
  const calls = [];
  const errors = [];
  const session = {
    interrupt: async (args) => calls.push(["interrupt", args]),
    wait: async (args) => { calls.push(["wait", args]); throw new Error("host wait unavailable"); },
  };
  const logger = { error: (...args) => errors.push(args) };
  assert.equal(await drainChildBeforeLeaseRelease(session, "child-2", logger), false);
  assert.deepEqual(calls.map((x) => x[0]), ["interrupt", "wait"]);
  assert.equal(errors.length, 1);
});
test("wait success is sufficient to confirm drained state when interrupt races completion", async () => {
  const errors = [];
  const session = {
    interrupt: async () => { throw new Error("already completed"); },
    wait: async () => undefined,
  };
  assert.equal(await drainChildBeforeLeaseRelease(session, "child-3", { error: (...args) => errors.push(args) }), true);
  assert.equal(errors.length, 1);
});
test("rejects invalid session inputs", async () => {
  await assert.rejects(drainChildBeforeLeaseRelease({}, "child"), /session interrupt\/wait APIs/);
  await assert.rejects(drainChildBeforeLeaseRelease({ interrupt(){}, wait(){} }, ""), /sessionID/);
});

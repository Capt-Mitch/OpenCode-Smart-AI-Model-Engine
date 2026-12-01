import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { acquireCloudSlot } from "../core/cross-process-cloud-slot.mjs";

const identity = async () => "1234567890123";
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "smo-cloud-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function factory() {
  return (options) => new (requireLease())({ ...options, getProcessIdentity: identity });
}
function requireLease() {
  // Static import is kept in this helper to make the test's lease identity deterministic.
  return CrossProcessLocalLease;
}
import { CrossProcessLocalLease } from "../core/cross-process-local-lease.mjs";

test("global cap is shared across provider IDs", async (t) => {
  const root = await fixture(t);
  const opts = { rootDirectory: root, globalMax: 2, providerMax: 1, pollIntervalMs: 20, maxWaitMs: 150 };
  const a = await acquireCloudSlot({ ...opts, providerID: "groq", leaseFactory: factory() });
  const b = await acquireCloudSlot({ ...opts, providerID: "zai", leaseFactory: factory() });
  const controller = new AbortController();
  const waiting = acquireCloudSlot({ ...opts, providerID: "openrouter", signal: controller.signal, leaseFactory: factory() });
  setTimeout(() => controller.abort("test"), 40);
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(await a.release(), true);
  assert.equal(await a.release(), false);
  await b.release();
});

test("provider limit is independent and other providers can proceed", async (t) => {
  const root = await fixture(t);
  const opts = { rootDirectory: root, globalMax: 2, providerMax: 1, pollIntervalMs: 20, maxWaitMs: 300 };
  const groq1 = await acquireCloudSlot({ ...opts, providerID: "groq", leaseFactory: factory() });
  const waitingGroq = acquireCloudSlot({ ...opts, providerID: "groq", leaseFactory: factory() });
  const zai = await acquireCloudSlot({ ...opts, providerID: "zai", leaseFactory: factory() });
  await zai.release();
  await groq1.release();
  const groq2 = await waitingGroq;
  await groq2.release();
});

test("provider-waiting request releases global slot instead of hoarding it", async (t) => {
  const root = await fixture(t);
  const opts = { rootDirectory: root, globalMax: 2, providerMax: 1, pollIntervalMs: 20, maxWaitMs: 300 };
  const groq1 = await acquireCloudSlot({ ...opts, providerID: "groq", leaseFactory: factory() });
  const groq2Promise = acquireCloudSlot({ ...opts, providerID: "groq", leaseFactory: factory() });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const zai = await acquireCloudSlot({ ...opts, providerID: "zai", leaseFactory: factory() });
  await zai.release();
  await groq1.release();
  const groq2 = await groq2Promise;
  await groq2.release();
});

test("aborted waiter does not leak global or provider leases", async (t) => {
  const root = await fixture(t);
  const opts = { rootDirectory: root, globalMax: 1, providerMax: 1, pollIntervalMs: 20, maxWaitMs: 300 };
  const held = await acquireCloudSlot({ ...opts, providerID: "groq", leaseFactory: factory() });
  const controller = new AbortController();
  const waiting = acquireCloudSlot({ ...opts, providerID: "zai", signal: controller.signal, leaseFactory: factory() });
  setTimeout(() => controller.abort("cancel"), 40);
  await assert.rejects(waiting, { name: "AbortError" });
  await held.release();
  const next = await acquireCloudSlot({ ...opts, providerID: "zai", leaseFactory: factory() });
  await next.release();
});

test("invalid provider and limits fail before admission", async (t) => {
  const root = await fixture(t);
  await assert.rejects(acquireCloudSlot({ rootDirectory: root, providerID: "bad/provider" }), /provider ID/);
  await assert.rejects(acquireCloudSlot({ rootDirectory: root, providerID: "groq", globalMax: 0 }), /globalMax/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CrossProcessLocalLease, LeaseBusyError, LeaseOwnershipError, LeaseStateError, defaultLeaseRoot } from "../core/cross-process-local-lease.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "smo-lease-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("independent lease instances share one atomic local slot", async (t) => {
  const root = await fixture(t);
  const first = new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" });
  const second = new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" });
  await first.acquire();
  await assert.rejects(second.acquire(), LeaseBusyError);
  assert.equal((await CrossProcessLocalLease.inspect({ rootDirectory: root })).held, true);
  await first.release();
  await second.acquire();
  await second.release();
});

test("parallel contenders cannot both acquire", async (t) => {
  const root = await fixture(t);
  const contenders = Array.from({ length: 12 }, () => new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" }));
  const outcomes = await Promise.all(contenders.map(async (lease) => {
    try { await lease.acquire(); return { lease, acquired: true }; }
    catch (error) { if (error instanceof LeaseBusyError) return { lease, acquired: false }; throw error; }
  }));
  assert.equal(outcomes.filter((x) => x.acquired).length, 1);
  await outcomes.find((x) => x.acquired).lease.release();
});

test("release is idempotent and only the owner may release", async (t) => {
  const root = await fixture(t);
  const owner = new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" });
  const impostor = new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" });
  await owner.acquire();
  await assert.rejects(impostor.release(), LeaseOwnershipError);
  assert.equal(await owner.release(), true);
  assert.equal(await owner.release(), false);
});

test("tampered lease token fails closed without deleting lease", async (t) => {
  const root = await fixture(t);
  const owner = new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" });
  await owner.acquire();
  const file = path.join(root, "local-subagent", "owner.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  record.token = "not-the-owner-token";
  await writeFile(file, JSON.stringify(record));
  await assert.rejects(owner.release(), LeaseOwnershipError);
  assert.equal((await CrossProcessLocalLease.inspect({ rootDirectory: root })).held, true);
});

test("stale recovery requires a changed same-host Windows process creation identity", async (t) => {
  const root = await fixture(t);
  const leaseDir = path.join(root, "local-subagent");
  await mkdir(leaseDir);
  await writeFile(path.join(leaseDir, "owner.json"), JSON.stringify({
    schemaVersion: 1, token: "dead-owner", pid: 424242, host: "test-host", processIdentity: "1234567890123",
    createdAt: new Date().toISOString(), purpose: "test",
  }));
  const alive = await CrossProcessLocalLease.recoverIfOwnerDead({
    rootDirectory: root, currentHost: "test-host", getProcessIdentity: async () => "1234567890123",
  });
  assert.deepEqual(alive, { recovered: false, reason: "owner-process-alive" });
  const wrongHost = await CrossProcessLocalLease.recoverIfOwnerDead({
    rootDirectory: root, currentHost: "other-host", getProcessIdentity: async () => "1234567890124",
  });
  assert.deepEqual(wrongHost, { recovered: false, reason: "different-host" });
  const dead = await CrossProcessLocalLease.recoverIfOwnerDead({
    rootDirectory: root, currentHost: "test-host", getProcessIdentity: async () => ({ status: "absent" }),
  });
  assert.deepEqual(dead, { recovered: true, reason: "owner-process-absent" });
  assert.deepEqual(await CrossProcessLocalLease.inspect({ rootDirectory: root }), { held: false });
});

test("malformed or incomplete lock state fails closed", async (t) => {
  const root = await fixture(t);
  const leaseDir = path.join(root, "local-subagent");
  await mkdir(leaseDir);
  await assert.rejects(CrossProcessLocalLease.inspect({ rootDirectory: root }), LeaseStateError);
  await assert.rejects(new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" }).acquire(), LeaseBusyError);
});

test("pre-aborted acquisition never creates a lease", async (t) => {
  const root = await fixture(t);
  const controller = new AbortController();
  controller.abort("cancelled");
  const lease = new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" });
  await assert.rejects(lease.acquire({ signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(await CrossProcessLocalLease.inspect({ rootDirectory: root }), { held: false });
});

test("separate OS processes contend on the same lease directory", async (t) => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const root = await fixture(t);
  const moduleUrl = new URL("../core/cross-process-local-lease.mjs", import.meta.url).href;
  const script = `
    const { CrossProcessLocalLease } = await import(process.argv[2]);
    const lease = new CrossProcessLocalLease({ rootDirectory: process.argv[1] });
    await lease.acquire({ purpose: "cross-process-test" });
    console.log("LEASE_ACQUIRED");
    await new Promise((resolve) => setTimeout(resolve, 700));
    await lease.release();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, root, moduleUrl], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (!child.killed) child.kill(); });
  let output = "";
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("child did not acquire lease")), 5000);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("LEASE_ACQUIRED")) { clearTimeout(timeout); resolve(); }
    });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("exit", (code) => { if (code !== 0) { clearTimeout(timeout); reject(new Error("lease worker exited: " + code)); } });
  });
  const contender = new CrossProcessLocalLease({ rootDirectory: root, getProcessIdentity: async () => "1234567890123" });
  await assert.rejects(contender.acquire(), LeaseBusyError);
  await new Promise((resolve, reject) => {
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("lease worker failed: " + code)));
  });
  await contender.acquire();
  await contender.release();
});

test("stale recovery recognizes PID reuse only when creation identity changes", async (t) => {
  const root = await fixture(t);
  const leaseDir = path.join(root, "local-subagent");
  await mkdir(leaseDir);
  await writeFile(path.join(leaseDir, "owner.json"), JSON.stringify({
    schemaVersion: 1, token: "old-owner", pid: 424243, host: "test-host", processIdentity: "1234567890123",
    createdAt: new Date().toISOString(), purpose: "pid-reuse-test",
  }));
  const result = await CrossProcessLocalLease.recoverIfOwnerDead({
    rootDirectory: root, currentHost: "test-host",
    getProcessIdentity: async () => "1234567890124",
  });
  assert.deepEqual(result, { recovered: true, reason: "owner-pid-reused" });
});

test("unknown process identity never permits stale lease recovery", async (t) => {
  const root = await fixture(t);
  const leaseDir = path.join(root, "local-subagent");
  await mkdir(leaseDir);
  await writeFile(path.join(leaseDir, "owner.json"), JSON.stringify({
    schemaVersion: 1, token: "unknown-owner", pid: 424244, host: "test-host", processIdentity: "1234567890123",
    createdAt: new Date().toISOString(), purpose: "unknown-test",
  }));
  const result = await CrossProcessLocalLease.recoverIfOwnerDead({
    rootDirectory: root, currentHost: "test-host",
    getProcessIdentity: async () => ({ status: "unknown" }),
  });
  assert.deepEqual(result, { recovered: false, reason: "owner-identity-unknown" });
  assert.equal((await CrossProcessLocalLease.inspect({ rootDirectory: root })).held, true);
});
test("default lease root is stable and honors Windows LocalAppData", () => {
  assert.equal(
    defaultLeaseRoot({ LOCALAPPDATA: "C:\\\\Users\\\\tester\\\\AppData\\\\Local" }, "C:\\\\Users\\\\tester"),
    path.join("C:\\\\Users\\\\tester\\\\AppData\\\\Local", "SmartModelOrchestrator", "leases"),
  );
  assert.equal(
    defaultLeaseRoot({}, "C:\\\\Users\\\\tester"),
    path.join("C:\\\\Users\\\\tester", "AppData", "Local", "SmartModelOrchestrator", "leases"),
  );
});
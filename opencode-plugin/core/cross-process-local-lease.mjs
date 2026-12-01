import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import path from "node:path";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { getWindowsProcessStartIdentity } from "./windows-process-identity.mjs";

/**
 * Cross-process, same-user local-subagent lease.
 *
 * Acquisition is an atomic directory creation. A lease is never reclaimed
 * automatically based on age or heartbeat: a live but stalled inference must
 * not allow a second local model child to start.
 *
 * Explicit recovery requires either confirmed PID absence or a different
 * verified Windows process creation timestamp. PID reuse cannot inherit a
 * stale lease. Unknown identity always fails closed.
 *
 * Scope: OpenCode processes running as the same Windows user on the same host.
 */
export class LeaseBusyError extends Error {
  constructor(message = "A local-model subagent lease is already held") {
    super(message);
    this.name = "LeaseBusyError";
  }
}
export class LeaseOwnershipError extends Error {
  constructor(message = "Lease ownership could not be verified") {
    super(message);
    this.name = "LeaseOwnershipError";
  }
}
export class LeaseStateError extends Error {
  constructor(message = "Lease state is missing, malformed, or ambiguous; failing closed") {
    super(message);
    this.name = "LeaseStateError";
  }
}

const SCHEMA_VERSION = 1;
const OWNER_FILE = "owner.json";

function defaultRoot(env = process.env, home = process.env.USERPROFILE ?? process.env.HOME ?? ".") {
  const base = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return path.join(base, "SmartModelOrchestrator", "leases");
}

/** Canonical same-user, same-machine root shared by all OpenCode processes. */
export function defaultLeaseRoot(env = process.env, home = process.env.USERPROFILE ?? process.env.HOME ?? ".") {
  return defaultRoot(env, home);
}
function parseOwner(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { throw new LeaseStateError("Lease owner metadata is not valid JSON"); }
  if (!value || value.schemaVersion !== SCHEMA_VERSION ||
      typeof value.token !== "string" || !value.token ||
      !Number.isSafeInteger(value.pid) || value.pid <= 0 ||
      typeof value.host !== "string" || !value.host ||
      typeof value.processIdentity !== "string" || !/^\d{10,}$/.test(value.processIdentity) ||
      typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))) {
    throw new LeaseStateError("Lease owner metadata failed schema validation");
  }
  return value;
}
function normalizeIdentity(result) {
  // String form is retained for deterministic unit-test injection.
  if (typeof result === "string" && /^\d{10,}$/.test(result))
    return { status: "found", identity: result };
  if (result && ["found", "absent", "unknown"].includes(result.status)) {
    if (result.status === "found" && typeof result.identity === "string" && /^\d{10,}$/.test(result.identity))
      return { status: "found", identity: result.identity };
    if (result.status !== "found") return { status: result.status };
  }
  return { status: "unknown" };
}
async function readIdentity(getProcessIdentity, pid) {
  try { return normalizeIdentity(await getProcessIdentity(pid)); }
  catch { return { status: "unknown" }; }
}
async function removeIfEmpty(directory) {
  try {
    const names = await readdir(directory);
    if (names.length === 0) await rm(directory);
  } catch { /* preserve ambiguous state and fail closed */ }
}
async function restoreOrPreserve(tombstone, directory) {
  try {
    await access(directory);
    return false;
  } catch (error) {
    if (error?.code !== "ENOENT") return false;
  }
  try {
    await rename(tombstone, directory);
    return true;
  } catch {
    return false;
  }
}

export class CrossProcessLocalLease {
  #directory;
  #token;
  #released = false;

  constructor({
    rootDirectory = defaultRoot(),
    slot = "local-subagent",
    pid = process.pid,
    host = hostname(),
    getProcessIdentity = getWindowsProcessStartIdentity,
  } = {}) {
    if (!path.isAbsolute(rootDirectory)) throw new TypeError("rootDirectory must be absolute");
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(slot)) throw new TypeError("invalid lease slot");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError("invalid process id");
    this.#directory = path.join(rootDirectory, slot);
    this.pid = pid;
    this.host = host;
    this.getProcessIdentity = getProcessIdentity;
  }

  get directory() { return this.#directory; }

  /** @param {{ signal?: AbortSignal, purpose?: string }} options */
  async acquire({ signal, purpose = "local-model-subagent" } = {}) {
    if (signal?.aborted) throw abortError(signal.reason);
    if (this.#token) throw new Error("This lease instance already owns a lease");
    await mkdir(path.dirname(this.#directory), { recursive: true });
    try {
      await mkdir(this.#directory); // atomic cross-process admission point
    } catch (error) {
      if (error?.code === "EEXIST") throw new LeaseBusyError();
      throw error;
    }

    const token = randomUUID();
    const identity = await readIdentity(this.getProcessIdentity, this.pid);
    if (identity.status !== "found") {
      await removeIfEmpty(this.#directory);
      throw new LeaseStateError("Could not verify Windows process creation identity; refusing local admission");
    }
    const owner = {
      schemaVersion: SCHEMA_VERSION,
      processIdentity: identity.identity,
      token,
      pid: this.pid,
      host: this.host,
      createdAt: new Date().toISOString(),
      purpose: String(purpose).slice(0, 160),
    };
    try {
      if (signal?.aborted) throw abortError(signal.reason);
      await writeFile(path.join(this.#directory, OWNER_FILE), JSON.stringify(owner), { flag: "wx" });
      this.#token = token;
      return Object.freeze({ token, pid: this.pid, host: this.host, directory: this.#directory });
    } catch (error) {
      await removeIfEmpty(this.#directory);
      throw error;
    }
  }

  async release() {
    if (this.#released) return false;
    if (!this.#token) throw new LeaseOwnershipError("This instance does not own a lease");
    let owner;
    try { owner = parseOwner(await readFile(path.join(this.#directory, OWNER_FILE), "utf8")); }
    catch (error) { throw new LeaseOwnershipError(error.message); }
    const currentIdentity = await readIdentity(this.getProcessIdentity, this.pid);
    if (owner.token !== this.#token || owner.pid !== this.pid || owner.host !== this.host ||
        currentIdentity.status !== "found" || currentIdentity.identity !== owner.processIdentity) {
      throw new LeaseOwnershipError("Lease token or process identity does not match");
    }

    const tombstone = `${this.#directory}.released.${this.#token}`;
    try { await rename(this.#directory, tombstone); }
    catch (error) { throw new LeaseOwnershipError(`Could not atomically release lease: ${error.message}`); }

    // Revalidate the moved directory before deleting it. A competing recovery
    // or replacement must never cause this process to delete another owner's lease.
    let movedOwner;
    try { movedOwner = parseOwner(await readFile(path.join(tombstone, OWNER_FILE), "utf8")); }
    catch {
      await restoreOrPreserve(tombstone, this.#directory);
      throw new LeaseOwnershipError("Moved lease metadata could not be revalidated; refusing deletion");
    }
    if (movedOwner.token !== this.#token || movedOwner.pid !== this.pid ||
        movedOwner.host !== this.host || movedOwner.processIdentity !== owner.processIdentity) {
      await restoreOrPreserve(tombstone, this.#directory);
      throw new LeaseOwnershipError("Lease changed during release; refusing to delete another owner");
    }

    await rm(tombstone, { recursive: true, force: false });
    this.#released = true;
    this.#token = undefined;
    return true;
  }

  static async inspect({ rootDirectory = defaultRoot(), slot = "local-subagent" } = {}) {
    const directory = path.join(rootDirectory, slot);
    try {
      const owner = parseOwner(await readFile(path.join(directory, OWNER_FILE), "utf8"));
      return Object.freeze({
        held: true,
        owner: { pid: owner.pid, host: owner.host, createdAt: owner.createdAt, purpose: owner.purpose },
      });
    } catch (error) {
      if (error?.code === "ENOENT") {
        try {
          await access(directory);
          throw new LeaseStateError("Lease directory exists without readable owner metadata");
        } catch (nested) {
          if (nested instanceof LeaseStateError) throw nested;
          if (nested?.code === "ENOENT") return Object.freeze({ held: false });
          throw new LeaseStateError("Lease directory state is inaccessible");
        }
      }
      throw error instanceof LeaseStateError ? error : new LeaseStateError(error.message);
    }
  }

  /**
   * Explicit administrative recovery. Never call automatically on startup.
   * Only same-host confirmed absence or a changed, verified Windows process
   * creation timestamp permits reclamation. Unknown state fails closed.
   */
  static async recoverIfOwnerDead({
    rootDirectory = defaultRoot(),
    slot = "local-subagent",
    currentHost = hostname(),
    getProcessIdentity = getWindowsProcessStartIdentity,
  } = {}) {
    const directory = path.join(rootDirectory, slot);
    let owner;
    try { owner = parseOwner(await readFile(path.join(directory, OWNER_FILE), "utf8")); }
    catch (error) {
      if (error?.code === "ENOENT") return Object.freeze({ recovered: false, reason: "no-lease" });
      throw error instanceof LeaseStateError ? error : new LeaseStateError(error.message);
    }
    if (owner.host !== currentHost) return Object.freeze({ recovered: false, reason: "different-host" });

    const identity = await readIdentity(getProcessIdentity, owner.pid);
    if (identity.status === "unknown") return Object.freeze({ recovered: false, reason: "owner-identity-unknown" });
    if (identity.status === "found" && identity.identity === owner.processIdentity)
      return Object.freeze({ recovered: false, reason: "owner-process-alive" });

    const tombstone = `${directory}.recovery.${randomUUID()}`;
    try { await rename(directory, tombstone); }
    catch (error) {
      if (error?.code === "ENOENT") return Object.freeze({ recovered: false, reason: "lease-changed" });
      throw new LeaseStateError(`Could not isolate stale lease: ${error.message}`);
    }

    let movedOwner;
    try { movedOwner = parseOwner(await readFile(path.join(tombstone, OWNER_FILE), "utf8")); }
    catch {
      await restoreOrPreserve(tombstone, directory);
      throw new LeaseStateError("Moved stale lease metadata could not be revalidated");
    }
    if (movedOwner.token !== owner.token || movedOwner.pid !== owner.pid ||
        movedOwner.host !== owner.host || movedOwner.processIdentity !== owner.processIdentity) {
      await restoreOrPreserve(tombstone, directory);
      return Object.freeze({ recovered: false, reason: "lease-changed" });
    }

    await rm(tombstone, { recursive: true, force: false });
    return Object.freeze({
      recovered: true,
      reason: identity.status === "absent" ? "owner-process-absent" : "owner-pid-reused",
    });
  }
}

function abortError(reason) {
  const error = new Error(reason ? String(reason) : "Local lease acquisition cancelled");
  error.name = "AbortError";
  return error;
}

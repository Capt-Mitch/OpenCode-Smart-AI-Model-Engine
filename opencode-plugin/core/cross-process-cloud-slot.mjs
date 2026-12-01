import path from "node:path";
import { CrossProcessLocalLease, LeaseBusyError } from "./cross-process-local-lease.mjs";

function abortError(reason) {
  const error = new Error(reason ? String(reason) : "Cloud concurrency admission cancelled");
  error.name = "AbortError";
  return error;
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal.reason));
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError(signal.reason));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function tryAcquire({ rootDirectory, prefix, capacity, signal, purpose, leaseFactory }) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 32)
    throw new TypeError("capacity must be an integer from 1 to 32");
  for (let index = 1; index <= capacity; index++) {
    if (signal?.aborted) throw abortError(signal.reason);
    const lease = leaseFactory({ rootDirectory, slot: prefix + "-" + index });
    try {
      await lease.acquire({ signal, purpose });
      return lease;
    } catch (error) {
      if (!(error instanceof LeaseBusyError)) throw error;
    }
  }
  return null;
}

/**
 * Cross-process cloud admission with a global ceiling and provider-specific
 * ceilings. Both use the same atomic lease primitive as local inference.
 *
 * It acquires the global slot first, then the provider slot. If the provider
 * is saturated, it releases the global slot before waiting, avoiding slot
 * hoarding and deadlock. Locks are per Windows user/host; stale recovery is
 * explicit and fail-closed.
 */
export async function acquireCloudSlot({
  rootDirectory,
  providerID,
  providerMax = 1,
  globalMax = 4,
  signal,
  purpose = "cloud-model-subagent",
  pollIntervalMs = 750,
  maxWaitMs = 6 * 60 * 60 * 1000,
  leaseFactory = (options) => new CrossProcessLocalLease(options),
}) {
  if (typeof rootDirectory !== "string" || !path.isAbsolute(rootDirectory))
    throw new TypeError("rootDirectory must be an absolute path");
  if (typeof providerID !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(providerID))
    throw new TypeError("invalid provider ID");
  if (!Number.isSafeInteger(globalMax) || globalMax < 1 || globalMax > 16)
    throw new TypeError("globalMax must be an integer from 1 to 16");
  if (!Number.isSafeInteger(providerMax) || providerMax < 1 || providerMax > 32)
    throw new TypeError("providerMax must be an integer from 1 to 32");
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 10_000)
    throw new TypeError("pollIntervalMs must be from 10 to 10000 ms");
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 24 * 60 * 60 * 1000)
    throw new TypeError("maxWaitMs must be from 1 ms to 24 hours");

  const globalRoot = path.join(rootDirectory, "cloud-global");
  const providerRoot = path.join(rootDirectory, "cloud", providerID);
  const started = Date.now();

  while (Date.now() - started < maxWaitMs) {
    if (signal?.aborted) throw abortError(signal.reason);
    const globalLease = await tryAcquire({
      rootDirectory: globalRoot, prefix: "global-cloud", capacity: globalMax,
      signal, purpose, leaseFactory,
    });
    if (!globalLease) {
      await delay(pollIntervalMs, signal);
      continue;
    }

    let providerLease;
    try {
      providerLease = await tryAcquire({
        rootDirectory: providerRoot, prefix: "cloud-subagent", capacity: providerMax,
        signal, purpose, leaseFactory,
      });
    } catch (error) {
      await globalLease.release();
      throw error;
    }

    if (providerLease) {
      let released = false;
      return Object.freeze({
        async release() {
          if (released) return false;
          released = true;
          try { await providerLease.release(); }
          finally { await globalLease.release(); }
          return true;
        },
      });
    }

    await globalLease.release();
    await delay(pollIntervalMs, signal);
  }
  throw new Error("Timed out waiting for global/provider cloud concurrency capacity");
}

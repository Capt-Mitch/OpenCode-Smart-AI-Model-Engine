import { randomUUID } from "node:crypto";

const DEFAULT_TTL_SECONDS = 90;
const MAX_TTL_SECONDS = 120;
const DEFAULT_QUEUE_WAIT_MS = 6 * 60 * 60 * 1000;
const DEFAULT_POLL_MS = 500;

function abortError() {
  const error = new Error("Remote admission cancelled");
  error.name = "AbortError";
  return error;
}

function validateGrant(grant) {
  if (!grant || grant.status !== "granted") throw new Error("Coordinator did not return a granted lease");
  if (typeof grant.lease_id !== "string" || !grant.lease_id) throw new Error("Coordinator grant omitted lease_id");
  if (typeof grant.capability !== "string" || !grant.capability) throw new Error("Coordinator grant omitted capability");
  if (!Number.isSafeInteger(grant.fence) || grant.fence < 1) throw new Error("Coordinator grant has an invalid fencing token");
  return grant;
}

async function delay(ms, signal) {
  if (signal?.aborted) return;
  await new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

async function releaseBestEffort(relay, sessionID, grant) {
  try {
    const result = await relay.requestJson("/v1/smo/release", {
      method: "POST",
      payload: {
        session_id: sessionID,
        lease_id: grant.lease_id,
        fence: grant.fence,
        capability: grant.capability,
      },
    });
    return result?.released === true;
  } catch {
    return false;
  }
}

async function cancelAndReconcile(relay, sessionID, payload, ticketID) {
  if (ticketID) {
    await relay.requestJson("/v1/smo/cancel", {
      method: "POST",
      payload: { session_id: sessionID, ticket_id: ticketID },
    });
  }
  // The queue may have been promoted concurrently with cancellation. Re-read
  // the idempotent admission result and release any grant before returning.
  const current = await relay.requestJson("/v1/smo/admit", {
    method: "POST",
    payload,
  });
  if (current?.status === "granted") {
    validateGrant(current);
    const released = await releaseBestEffort(relay, sessionID, current);
    if (!released) throw new Error("Admission was granted during cancellation but release could not be confirmed; owner recovery is required");
  } else if (current?.status !== "cancelled" && current?.status !== "queued") {
    throw new Error("Coordinator returned an ambiguous admission state during cancellation");
  }
}

/**
 * @param {object} options
 * @param {{requestJson: (path: string, options: any) => Promise<any>}} options.relay
 * @param {string} options.sessionID
 * @param {string} options.modelID
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.ttlSeconds]
 * @param {number} [options.maxWaitMs]
 * @param {number} [options.pollMs]
 */
export async function acquireRemoteAdmission({
  relay,
  sessionID,
  modelID,
  signal,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  maxWaitMs = DEFAULT_QUEUE_WAIT_MS,
  pollMs = DEFAULT_POLL_MS,
} = {}) {
  if (!relay || typeof relay.requestJson !== "function") throw new TypeError("An active mTLS relay is required");
  if (typeof sessionID !== "string" || !sessionID) throw new TypeError("sessionID is required");
  if (typeof modelID !== "string" || !modelID) throw new TypeError("modelID is required");
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 10 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new TypeError("ttlSeconds must be between 10 and 120");
  }
  if (signal?.aborted) throw abortError();

  const payload = {
    session_id: sessionID,
    model_id: modelID,
    idempotency_key: randomUUID(),
    ttl_seconds: ttlSeconds,
  };

  // Do not bind admission creation to the caller's abort signal. An aborted
  // POST can have committed remotely; await the bounded response and reconcile.
  const initial = await relay.requestJson("/v1/smo/admit", {
    method: "POST",
    payload,
  });

  if (initial?.status === "granted") {
    const grant = validateGrant(initial);
    if (signal?.aborted) {
      const released = await releaseBestEffort(relay, sessionID, grant);
      if (!released) throw new Error("Cancelled admission could not be released; owner recovery is required");
      throw abortError();
    }
    return grant;
  }

  if (initial?.status !== "queued" || typeof initial.ticket_id !== "string") {
    throw new Error("Coordinator returned an unsupported admission result");
  }

  const ticketID = initial.ticket_id;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await cancelAndReconcile(relay, sessionID, payload, ticketID);
      throw abortError();
    }

    const ticket = await relay.requestJson("/v1/smo/tickets/" + ticketID, {
      method: "GET",
      sessionID,
    });
    if (ticket?.state === "cancelled") throw new Error("Coordinator queue ticket was cancelled");
    if (ticket?.state === "granted") {
      const promoted = await relay.requestJson("/v1/smo/admit", {
        method: "POST",
        payload,
      });
      if (promoted?.status === "granted") {
        const grant = validateGrant(promoted);
        if (signal?.aborted) {
          const released = await releaseBestEffort(relay, sessionID, grant);
          if (!released) throw new Error("Cancelled promoted admission could not be released; owner recovery is required");
          throw abortError();
        }
        return grant;
      }
      if (promoted?.status !== "queued") throw new Error("Promoted queue ticket did not resolve to a lease");
    }

    await delay(pollMs);
  }

  await cancelAndReconcile(relay, sessionID, payload, ticketID);
  throw new Error("Timed out waiting for the Serenity admission queue; the ticket was cancelled or reconciled");
}

/**
 * @param {object} options
 * @param {{requestJson: (path: string, options: any) => Promise<any>}} options.relay
 * @param {string} options.sessionID
 * @param {any} options.lease
 * @param {number} [options.ttlSeconds]
 */
export async function renewRemoteAdmission({
  relay,
  sessionID,
  lease,
  ttlSeconds = DEFAULT_TTL_SECONDS,
} = {}) {
  validateGrant(lease);
  const renewed = await relay.requestJson("/v1/smo/renew", {
    method: "POST",
    payload: {
      session_id: sessionID,
      lease_id: lease.lease_id,
      fence: lease.fence,
      capability: lease.capability,
      ttl_seconds: ttlSeconds,
    },
  });
  return validateGrant(renewed);
}

/**
 * @param {object} options
 * @param {{requestJson: (path: string, options: any) => Promise<any>}} options.relay
 * @param {string} options.sessionID
 * @param {any} options.lease
 */
export async function releaseRemoteAdmission({ relay, sessionID, lease } = {}) {
  validateGrant(lease);
  const result = await relay.requestJson("/v1/smo/release", {
    method: "POST",
    payload: {
      session_id: sessionID,
      lease_id: lease.lease_id,
      fence: lease.fence,
      capability: lease.capability,
    },
  });
  if (result?.released !== true) throw new Error("Coordinator did not confirm lease release");
  return result;
}

/**
 * @param {object} options
 * @param {{requestJson: (path: string, options: any) => Promise<any>}} options.relay
 * @param {string} options.sessionID
 * @param {any} options.initialLease
 * @param {(lease: any) => void} [options.updateLease]
 * @param {(error: unknown) => void | Promise<void>} [options.onFailure]
 * @param {number} [options.ttlSeconds]
 * @param {number} [options.renewEveryMs]
 */
export function startRemoteLeaseRenewal({
  relay,
  sessionID,
  initialLease,
  updateLease,
  onFailure,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  renewEveryMs = 30000,
} = {}) {
  validateGrant(initialLease);
  if (!Number.isSafeInteger(renewEveryMs) || renewEveryMs < 1 || renewEveryMs >= ttlSeconds * 1000) {
    throw new TypeError("renewEveryMs must be positive and shorter than the lease TTL");
  }
  const controller = new AbortController();
  let currentLease = initialLease;
  let failure;

  const done = (async () => {
    while (!controller.signal.aborted) {
      try { await delay(renewEveryMs, controller.signal); } catch { return; }
      if (controller.signal.aborted) return;
      try {
        const renewed = await renewRemoteAdmission({
          relay,
          sessionID,
          lease: currentLease,
          ttlSeconds,
        });
        currentLease = renewed;
        if (typeof updateLease === "function") updateLease(renewed);
      } catch (error) {
        failure = error;
        try { if (typeof onFailure === "function") await onFailure(error); } catch {}
        return;
      }
    }
  })();

  return Object.freeze({
    stop: async () => {
      controller.abort();
      await done;
    },
    get lease() { return currentLease; },
    get failure() { return failure; },
  });
}

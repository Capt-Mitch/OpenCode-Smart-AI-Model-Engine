const HEADER_NAMES = Object.freeze({
  relayToken: "X-SMO-Relay-Token",
  leaseID: "X-Jarvis-Lease-ID",
  sessionID: "X-Jarvis-Session-ID",
  fence: "X-Jarvis-Fence",
  capability: "X-Jarvis-Capability",
});

function assertNonEmpty(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    throw new TypeError(name + " must be a non-empty bounded string");
  }
}

function validateLease(lease) {
  if (!lease || lease.status !== "granted") throw new Error("A granted remote admission lease is required");
  assertNonEmpty(lease.lease_id, "lease_id");
  assertNonEmpty(lease.capability, "capability");
  if (!Number.isSafeInteger(lease.fence) || lease.fence < 1) {
    throw new TypeError("fence must be a positive safe integer");
  }
}

export function createModelRequestRouter() {
  const routes = new Map();

  function register(sessionID, route) {
    assertNonEmpty(sessionID, "sessionID");
    if (routes.has(sessionID)) throw new Error("A model-request route already exists for this child session");
    if (!route || typeof route !== "object") throw new TypeError("route is required");
    assertNonEmpty(route.providerID, "providerID");
    assertNonEmpty(route.modelID, "modelID");
    assertNonEmpty(route.baseURL, "baseURL");
    assertNonEmpty(route.token, "relay token");
    validateLease(route.lease);
    const record = {
      providerID: route.providerID,
      modelID: route.modelID,
      baseURL: route.baseURL,
      token: route.token,
      clientSessionID: sessionID,
      lease: { ...route.lease },
    };
    routes.set(sessionID, record);
    let active = true;
    return Object.freeze({
      updateLease(nextLease) {
        if (!active) throw new Error("Cannot update a removed model-request route");
        validateLease(nextLease);
        record.lease = { ...nextLease };
      },
      dispose() {
        if (!active) return false;
        active = false;
        return routes.delete(sessionID);
      },
    });
  }

  function apply(event) {
    if (!event || typeof event !== "object") throw new TypeError("model.request event is required");
    const route = routes.get(event.sessionID);
    if (!route) return false;
    if (event.kind !== "chat") {
      throw new Error("The SMO gateway does not support model request kind '" + String(event.kind) + "'");
    }
    if (event.model?.providerID !== route.providerID || event.model?.id !== route.modelID) {
      throw new Error("Child model identity changed after admission; refusing direct or mismatched routing");
    }
    if (!event.headers || typeof event.headers !== "object" || Array.isArray(event.headers)) {
      throw new Error("OpenCode model.request did not provide a mutable headers object");
    }

    event.baseURL = route.baseURL;
    event.headers[HEADER_NAMES.relayToken] = route.token;
    event.headers[HEADER_NAMES.leaseID] = route.lease.lease_id;
    event.headers[HEADER_NAMES.sessionID] = route.clientSessionID;
    event.headers[HEADER_NAMES.fence] = String(route.lease.fence);
    event.headers[HEADER_NAMES.capability] = route.lease.capability;
    return true;
  }

  return Object.freeze({
    register,
    apply,
    has(sessionID) { return routes.has(sessionID); },
    get size() { return routes.size; },
    disposeAll() {
      const count = routes.size;
      routes.clear();
      return count;
    },
  });
}

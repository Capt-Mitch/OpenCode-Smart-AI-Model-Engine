import { randomBytes } from "node:crypto";
import { spawn as nodeSpawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isIP } from "node:net";

const CONTROL_POSTS = new Set([
  "/v1/smo/admit",
  "/v1/smo/renew",
  "/v1/smo/release",
  "/v1/smo/cancel",
]);
const TICKET_PATH = /^\/v1\/smo\/tickets\/[A-Za-z0-9_-]{16,96}$/;

function validateProductionEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError("gatewayRelay.upstreamBaseUrl must be a valid HTTPS origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new TypeError("gatewayRelay upstream must be a bare HTTPS origin");
  }
  if (isIP(url.hostname) !== 4) throw new TypeError("gatewayRelay upstream must use the Serenity Tailscale IPv4 address");
  const octets = url.hostname.split(".").map(Number);
  if (octets[0] !== 100 || octets[1] < 64 || octets[1] > 127 || url.port !== "7443") {
    throw new TypeError("gatewayRelay upstream must be a 100.64.0.0/10 Tailscale address on port 7443");
  }
  return url.origin;
}

function validateThumbprint(value, name) {
  if (typeof value !== "string" || !/^[A-Fa-f0-9]{40}$/.test(value.replace(/\s/g, ""))) {
    throw new TypeError(name + " must be a SHA-1 certificate thumbprint");
  }
  return value.replace(/\s/g, "").toUpperCase();
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Windows relay did not stop within the shutdown deadline"));
    }, timeoutMs);
    const onExit = () => { cleanup(); resolve(); };
    const onError = (error) => { cleanup(); reject(error); };
    function cleanup() {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
    }
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

/**
 * Start the Windows certificate-store mTLS relay.
 * @param {object} options
 * @param {string} options.scriptPath
 * @param {string} options.upstreamBaseUrl
 * @param {string} options.clientCertificateThumbprint
 * @param {string} options.serverCertificateThumbprint
 * @param {string} [options.powershellPath]
 * @param {number} [options.startupTimeoutMs]
 * @param {(line: string) => void} [options.onTelemetry]
 * @param {typeof nodeSpawn} [options.spawn]
 */
export async function startWindowsStoreRelay({
  scriptPath,
  upstreamBaseUrl,
  clientCertificateThumbprint,
  serverCertificateThumbprint,
  powershellPath = "powershell.exe",
  startupTimeoutMs = 15000,
  onTelemetry,
  spawn = nodeSpawn,
} = {}) {
  if (process.platform !== "win32") throw new Error("The Windows certificate-store relay is available only on Windows");
  if (typeof scriptPath !== "string" || !scriptPath) throw new TypeError("relay scriptPath is required");
  const upstream = validateProductionEndpoint(upstreamBaseUrl);
  const clientThumbprint = validateThumbprint(clientCertificateThumbprint, "clientCertificateThumbprint");
  const serverThumbprint = validateThumbprint(serverCertificateThumbprint, "serverCertificateThumbprint");
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1000 || startupTimeoutMs > 60000) {
    throw new TypeError("startupTimeoutMs must be between 1000 and 60000");
  }

  const token = randomBytes(32).toString("base64url");
  const tempDirectory = await mkdtemp(join(tmpdir(), "smo-windows-relay-"));
  const configPath = join(tempDirectory, "relay-config.json");
  await writeFile(configPath, JSON.stringify({
    upstreamBaseUrl: upstream,
    clientCertificateThumbprint: clientThumbprint,
    serverCertificateThumbprint: serverThumbprint,
    listenPort: 0,
  }), { encoding: "utf8", mode: 0o600 });

  let child;
  let readline;
  let stderrTail = "";
  let localBaseURL;
  let stopped = false;
  try {
    child = spawn(powershellPath, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", scriptPath, "-ConfigPath", configPath,
    ], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
    });
    readline = createInterface({ input: child.stdout });
    const startup = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Windows relay startup timed out")), startupTimeoutMs);
      const onExit = (code, signal) => {
        if (!localBaseURL) reject(new Error(
          "Windows relay exited before READY (code=" + code + ", signal=" + signal + "): " + stderrTail.slice(-1200)
        ));
      };
      child.on("exit", onExit);
      child.on("error", (error) => {
        if (!localBaseURL) reject(error);
      });
      readline.on("line", (line) => {
        if (line.startsWith("READY ")) {
          const port = Number(line.slice(6).trim());
          if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
            reject(new Error("Windows relay returned an invalid loopback port"));
            return;
          }
          localBaseURL = "http://127.0.0.1:" + port + "/v1";
          clearTimeout(timer);
          resolve();
          return;
        }
        if (line.startsWith("TELEMETRY ") && typeof onTelemetry === "function") {
          try { onTelemetry(line); } catch { /* Telemetry observers must not affect routing. */ }
        }
      });
    });
    child.stdin.write(token + "\n");
    await startup;
  } catch (error) {
    try { readline?.close(); } catch {}
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch {}
      try { await waitForExit(child, 2000); } catch {}
    }
    await rm(tempDirectory, { recursive: true, force: true });
    throw error;
  }

  const origin = localBaseURL.replace(/\/v1$/, "");
  async function healthCheck() {
    const response = await fetch(origin + "/health", {
      method: "GET",
      headers: { "X-SMO-Relay-Token": token },
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error("Windows relay health check failed: HTTP " + response.status);
    const payload = await response.json();
    if (payload?.ok !== true || payload?.transport !== "mtls" || payload?.listener !== "loopback") {
      throw new Error("Windows relay returned an invalid health response");
    }
    return payload;
  }

  async function requestJson(path, { method, payload, sessionID, signal } = {}) {
    const isPost = CONTROL_POSTS.has(path) && method === "POST";
    const isTicket = method === "GET" && TICKET_PATH.test(path);
    const isGatewayHealth = path === "/v1/smo/health" && method === "GET";
    if (!isPost && !isTicket && !isGatewayHealth) throw new TypeError("Unsupported SMO relay control route");
    if (isPost && (!payload || typeof payload !== "object" || Array.isArray(payload))) {
      throw new TypeError("Control request payload must be an object");
    }
    if (isTicket && (typeof sessionID !== "string" || !sessionID)) {
      throw new TypeError("Ticket lookup requires the owning session ID");
    }
    const headers = {
      "X-SMO-Relay-Token": token,
      "Accept": "application/json",
    };
    if (isTicket) headers["X-Jarvis-Session-ID"] = sessionID;
    if (isPost) headers["Content-Type"] = "application/json";
    const response = await fetch(origin + path, {
      method,
      headers,
      body: isPost ? JSON.stringify(payload) : undefined,
      cache: "no-store",
      signal: signal ?? AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("SMO coordinator request failed: HTTP " + response.status);
    return response.json();
  }

  async function gatewayHealth() {
    return requestJson("/v1/smo/health", { method: "GET" });
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.write("STOP\n");
        child.stdin.end();
        try {
          await waitForExit(child, 5000);
        } catch {
          try { child.kill(); } catch {}
          try { await waitForExit(child, 2000); } catch {}
        }
      }
    } finally {
      try { readline?.close(); } catch {}
      await rm(tempDirectory, { recursive: true, force: true });
    }
  }

  return Object.freeze({
    baseURL: localBaseURL,
    token,
    healthCheck,
    requestJson,
    gatewayHealth,
    stop,
    get stopped() { return stopped; },
  });
}

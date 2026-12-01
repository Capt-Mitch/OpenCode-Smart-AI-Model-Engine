import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Return a tri-state process identity:
 * - found + creation timestamp: exact PID instance is running.
 * - absent: Windows confirms that PID does not exist.
 * - unknown: lookup failed or is unsupported; callers must fail closed.
 *
 * A creation timestamp distinguishes a dead process from a new process that
 * reused the same PID. Uses execFile (never a shell) and a validated integer.
 */
export async function getWindowsProcessStartIdentity(pid) {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0)
    return Object.freeze({ status: "unknown" });

  const powershell = process.env.SystemRoot
    ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
    : "powershell.exe";
  const script = `try { $p=Get-Process -Id ${pid} -ErrorAction Stop; "FOUND:" + $p.StartTime.ToUniversalTime().Ticks } catch { if ($_.FullyQualifiedErrorId -like "NoProcessFoundForGivenId*") { "ABSENT" } else { "UNKNOWN" } }`;
  try {
    const { stdout } = await execFileAsync(powershell, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script,
    ], { windowsHide: true, timeout: 3000, maxBuffer: 4096 });
    const value = stdout.trim();
    if (value === "ABSENT") return Object.freeze({ status: "absent" });
    if (value === "UNKNOWN") return Object.freeze({ status: "unknown" });
    const match = /^FOUND:(\d{10,})$/.exec(value);
    if (match) return Object.freeze({ status: "found", identity: match[1] });
    return Object.freeze({ status: "unknown" });
  } catch {
    return Object.freeze({ status: "unknown" });
  }
}

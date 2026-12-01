/**
 * Stop and positively drain a child before releasing its model-admission lease.
 * A failed wait is ambiguous: the caller must retain the lease for owner recovery.
 */
export async function drainChildBeforeLeaseRelease(session, sessionID, logger = console) {
  if (!session || typeof session.interrupt !== "function" || typeof session.wait !== "function")
    throw new TypeError("session interrupt/wait APIs are required");
  if (typeof sessionID !== "string" || !sessionID)
    throw new TypeError("sessionID is required");
  try {
    await session.interrupt({ sessionID, resume: false });
  } catch (error) {
    logger.error("SMO could not confirm child interruption; checking terminal state", error);
  }
  try {
    await session.wait({ sessionID });
    return true;
  } catch (error) {
    logger.error("SMO could not confirm child termination; admission lease must be retained", error);
    return false;
  }
}

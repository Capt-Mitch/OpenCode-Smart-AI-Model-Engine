/**
 * OpenCode 2.x local-directory compatibility entrypoint.
 *
 * The host discovers the root index.ts entrypoint. Keep the implementation
 * bundled in dist and delegate through a plain { id, setup } object at the
 * host boundary. This avoids relying on SDK wrapper semantics in the local
 * directory loader while preserving the plugin's normal ctx.options contract.
 */
import implementation from "./dist/index.js";

export default {
  id: "smart-model-orchestrator",
  async setup(ctx: any) {
    return implementation.setup(ctx);
  },
};

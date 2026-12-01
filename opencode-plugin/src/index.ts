import { Plugin, Skill } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { CrossProcessLocalLease, LeaseBusyError, defaultLeaseRoot } from "../core/cross-process-local-lease.mjs";
import { rankModels, TASKS, BILLING } from "../core/selector.mjs";
import { projectOpenCodeInventory } from "../core/opencode-catalog.mjs";
import { assertRoutingConfig } from "../core/policy-config.mjs";
import { containsPotentialSecret } from "../core/content-safety.mjs";
import { buildChildPermissions } from "../core/child-permissions.mjs";
import { acquireCloudSlot } from "../core/cross-process-cloud-slot.mjs";
import { compatibilityMessage, isSupportedOpenCodeVersion } from "../core/host-compatibility.mjs";
import { drainChildBeforeLeaseRelease } from "../core/child-drain.mjs";
import { createModelRequestRouter } from "../core/model-request-router.mjs";
import { startWindowsStoreRelay } from "../core/windows-store-relay-client.mjs";
import {
  acquireRemoteAdmission,
  releaseRemoteAdmission,
  startRemoteLeaseRenewal,
} from "../core/remote-admission.mjs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILLS = [
  { id: "smo-model-orchestration", name: "Model Orchestration", file: "../skills/model-orchestration/SKILL.md" },
  { id: "smo-provider-research", name: "Provider Research", file: "../skills/provider-research/SKILL.md" },
  { id: "smo-subagent-concurrency", name: "Subagent Concurrency", file: "../skills/subagent-concurrency/SKILL.md" },
];
const TASK_NAMES = Object.keys(TASKS);
type DataClass = "public" | "internal" | "confidential" | "secret";
type OrchestratorOptions = {
  enabled?: boolean;
  allowMetered?: boolean;
  defaultDataClass?: DataClass;
  dataClassByTask?: Record<string, DataClass>;
  providerPolicy?: Record<string, Record<string, any>>;
  modelPolicy?: Record<string, Record<string, any>>;
  evaluations?: Record<string, any>;
  health?: Record<string, any>;
  quotas?: Record<string, any>;
  globalCloudConcurrency?: number;
  gatewayRelay?: {
    enabled?: boolean;
    upstreamBaseUrl?: string;
    clientCertificateThumbprint?: string;
    serverCertificateThumbprint?: string;
    powershellPath?: string;
    startupTimeoutMs?: number;
  };
  [key: string]: unknown;
};
function objectOrEmpty(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}
function unwrap<T>(response: any): T {
  return (response && typeof response === "object" && "data" in response) ? response.data as T : response as T;
}
function selectAgent(agents: any[], task: string, requested?: string) {
  const subagents = agents.filter((agent) => agent?.mode === "subagent");
  if (requested) {
    const match = subagents.find((agent) => agent.id === requested);
    if (!match) throw new Error(`Requested agent '${requested}' is not an available subagent`);
    return match;
  }
  const preferred: Record<string, string> = {
    research: "research", architecture: "research", review: "research",
    reasoning: "planner", coding: "code", debugging: "code", testing: "code", routine: "general",
  };
  const exact = subagents.find((agent) => agent.id === preferred[task]);
  if (exact) return exact;
  if (subagents.length === 1) return subagents[0];
  throw new Error(
    `No unambiguous subagent for '${task}'. Available subagents: ${subagents.map((agent) => agent.id).join(", ") || "(none)"}. Specify agentID.`,
  );
}
function extractAssistantText(context: any): string {
  const messages = Array.isArray(context)
    ? context
    : Array.isArray(context?.messages) ? context.messages : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const role = message?.role ?? message?.info?.role;
    if (role !== "assistant") continue;
    if (typeof message.content === "string") return message.content;
    const parts = Array.isArray(message.parts) ? message.parts : message.content;
    if (Array.isArray(parts)) {
      const text = parts
        .filter((part: any) => part && (part.type === "text" || typeof part.text === "string"))
        .map((part: any) => String(part.text ?? ""))
        .join("");
      if (text) return text;
    }
  }
  return "";
}
function abortError() {
  const error = new Error("Delegation cancelled");
  error.name = "AbortError";
  return error;
}
async function delay(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) throw abortError();
  await new Promise<void>((resolveDelay, reject) => {
    const timer = setTimeout(done, ms);
    function cleanup() { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
    function done() { cleanup(); resolveDelay(); }
    function onAbort() { cleanup(); reject(abortError()); }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function acquireSlot({
  rootDirectory, slotPrefix, maxConcurrent, signal, purpose,
}: {
  rootDirectory: string; slotPrefix: string; maxConcurrent: number; signal: AbortSignal; purpose: string;
}) {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 32)
    throw new Error("Configured provider concurrency must be an integer from 1 to 32");
  const started = Date.now();
  const maxWaitMs = 6 * 60 * 60 * 1000;
  while (Date.now() - started < maxWaitMs) {
    if (signal.aborted) throw abortError();
    for (let index = 1; index <= maxConcurrent; index++) {
      const slot = slotPrefix + "-" + index;
      // Inspect before admission so an empty/corrupt lock directory fails
      // closed immediately instead of being mistaken for a live busy lease.
      const state = await CrossProcessLocalLease.inspect({ rootDirectory, slot });
      if (state.held) continue;
      const lease = new CrossProcessLocalLease({ rootDirectory, slot });
      try {
        await lease.acquire({ signal, purpose });
        return lease;
      } catch (error) {
        if (!(error instanceof LeaseBusyError)) throw error;
      }
    }
    await delay(750, signal);
  }
  throw new Error("Timed out waiting for an available model-concurrency slot");
}
async function buildCandidates(ctx: Plugin.Context, options: OrchestratorOptions) {
  const [providerResponse, modelResponse] = await Promise.all([ctx.provider.list(), ctx.model.list()]);
  const providerPolicy = objectOrEmpty(options.providerPolicy);
  const modelPolicy = objectOrEmpty(options.modelPolicy);
  const evaluations = objectOrEmpty(options.evaluations);
  const health = objectOrEmpty(options.health);
  const quotas = objectOrEmpty(options.quotas);
  return projectOpenCodeInventory({
    providers: unwrap(providerResponse),
    models: unwrap(modelResponse),
    providerPolicy, modelPolicy, evaluations, health, quotas,
  });
}

export default Plugin.define({
  id: "smart-model-orchestrator",
  async setup(ctx) {
    const options = objectOrEmpty(ctx.options) as OrchestratorOptions;
    // The disabled branch is intentionally inert: no transforms, tools, skills,
    // listeners, timers, model calls, or provider/config mutation.
    if (options.enabled !== true) return;
    if (!isSupportedOpenCodeVersion(ctx.app.version)) {
      console.error(compatibilityMessage(ctx.app.version));
      return;
    }

    assertRoutingConfig(options);

    const registrations: Array<{ dispose: () => void | Promise<void> }> = [];
    const loadedSkills = await Promise.all(SKILLS.map(async (skill) => ({
      ...skill,
      path: resolve(HERE, skill.file),
      content: await readFile(resolve(HERE, skill.file), "utf8"),
    })));
    const addSkill = await ctx.skill.transform((editor) => {
      for (const skill of loadedSkills) {
        // Skills are guidance, never a substitute for hard enforcement.
        editor.add({
          id: Skill.ID.make(skill.id),
          name: Skill.Name.make(skill.name),
          description: `Smart Model Orchestrator: ${skill.name.toLowerCase()} guidance`,
          autoinvoke: false,
          path: Skill.Info.fields.path.make(skill.path),
          content: skill.content,
        });
      }
    });
    registrations.push(addSkill);

    const modelRequestRouter = createModelRequestRouter();
    const retainedConcurrencyLeases = new Map<string, any>();
    const modelRequestHookAvailable = typeof ctx.session?.hook === "function";
    let windowsRelay: any;
    let modelRequestHookRegistration: any;
    let addTool: any;
    try {
      const relayOptions = objectOrEmpty(options.gatewayRelay);
      if (relayOptions.enabled === true && modelRequestHookAvailable) {
        try {
          windowsRelay = await startWindowsStoreRelay({
            scriptPath: resolve(HERE, "../relay/windows-store-mtls-relay.ps1"),
            upstreamBaseUrl: String(relayOptions.upstreamBaseUrl ?? ""),
            clientCertificateThumbprint: String(relayOptions.clientCertificateThumbprint ?? ""),
            serverCertificateThumbprint: String(relayOptions.serverCertificateThumbprint ?? ""),
            powershellPath: typeof relayOptions.powershellPath === "string" ? relayOptions.powershellPath : undefined,
            startupTimeoutMs: Number(relayOptions.startupTimeoutMs ?? 15000),
            onTelemetry: (line: string) => console.info("[SMO relay] " + line),
          });
          await windowsRelay.healthCheck();
          const gatewayHealth = await windowsRelay.gatewayHealth();
          if (
            gatewayHealth?.service_operational !== true ||
            gatewayHealth?.direct_strata_bypass_blocked !== true ||
            gatewayHealth?.production_ready !== true
          ) {
            throw new Error("Serenity gateway health did not prove production readiness and direct-Strata bypass prevention");
          }
        } catch (error) {
          try { await windowsRelay?.stop(); } catch {}
          windowsRelay = undefined;
          console.error(
            "SMO mTLS gateway unavailable; local models are excluded and direct Strata fallback is prohibited: " +
            (error instanceof Error ? error.message : String(error)),
          );
        }
      }

      if (modelRequestHookAvailable) {
        modelRequestHookRegistration = await ctx.session.hook("model.request", (event: any) => {
          modelRequestRouter.apply(event);
        });
      } else {
        console.warn("OpenCode model.request hook is unavailable in this host context; local model delegation is disabled.");
      }

      addTool = await ctx.tool.transform((editor) => {
      // OpenCode's native task/subagent tools can spawn children outside the
      // global local-model lease. Remove both known IDs so all delegation must
      // pass through this plugin's admission and billing policy.
      editor.remove("task");
      editor.remove("subagent");
      editor.add({
        name: "orchestrate_delegate",
        description:
          "Delegate a research, architecture, review, reasoning, coding, debugging, testing, or routine task to the highest-ranked eligible model. Enforces verified model-quality evidence, billing/quota/data-class policy, a cross-process single local-model slot, and provider concurrency limits. Requires an available subagent.",
        input: {
          type: "object",
          properties: {
            task: { type: "string", enum: TASK_NAMES, description: "Task class used for model quality ranking and billing priority." },
            prompt: { type: "string", minLength: 1, maxLength: 100000, description: "Complete task instructions for the child subagent." },
            agentID: { type: "string", description: "Optional exact OpenCode subagent ID. Must be mode=subagent." },
            requiredContextTokens: { type: "integer", minimum: 0 },
            requiredOutputTokens: { type: "integer", minimum: 0 },
            requiresStructuredOutput: { type: "boolean" },
            requiresStreaming: { type: "boolean" },
          },
          required: ["task", "prompt"],
          additionalProperties: false,
        },
        options: { namespace: "smo", codemode: false },
        execute: async (input: any, toolContext: any) => {
          try {
            const caller = unwrap<any>(await ctx.agent.get({ agentID: toolContext.agent }));
            if (caller?.mode === "subagent") {
              throw new Error("Nested delegation is disabled. A subagent must complete its assigned work rather than spawn another subagent.");
            }
            const signal: AbortSignal = toolContext.signal;
            if (signal.aborted) throw abortError();
            if (containsPotentialSecret(input.prompt)) throw new Error("Prompt appears to contain credentials or private-key material. Remove secrets before delegation.");

            const inventory = await buildCandidates(ctx, options);
            const agentsResponse = await ctx.agent.list();
            const agents = unwrap<any[]>(agentsResponse);
            const agent = selectAgent(agents, input.task, input.agentID);
            const allowMetered = options.allowMetered === true;
            const dataClass = objectOrEmpty(options.dataClassByTask)[input.task] ?? options.defaultDataClass ?? "internal";
            const eligibleCandidates = inventory.candidates.filter((candidate: any) => {
              const localCandidate = candidate.billing === BILLING.LOCAL && candidate.execution === "local";
              return !localCandidate || Boolean(windowsRelay && modelRequestHookAvailable);
            });
            const ranking = rankModels({
              task: input.task,
              candidates: eligibleCandidates,
              dataClass,
              requiredContextTokens: input.requiredContextTokens ?? 0,
              requiredOutputTokens: input.requiredOutputTokens ?? 0,
              requiresStructuredOutput: input.requiresStructuredOutput === true,
              requiresStreaming: input.requiresStreaming === true,
              allowMetered,
            });
            const selected = ranking.selected;
            if (!selected) {
              const details = ranking.rejected.slice(0, 12)
                .map((item) => `${item.id}: ${item.reasons.join("; ")}`).join("\n");
              throw new Error(
                `No model passed the eligibility and quality gates for task '${input.task}'. No delegation started.\n${details}`,
              );
            }
            if (selected.billing === BILLING.METERED && allowMetered !== true)
              throw new Error("Metered model rejected by spend policy");

            const chosen = inventory.candidates.find((candidate) => candidate.id === selected.id);
            if (!chosen) throw new Error("Selected model disappeared from the inventory snapshot");

            const isLocal = chosen.billing === BILLING.LOCAL && chosen.execution === "local";
            if (isLocal && (!windowsRelay || !modelRequestHookAvailable)) {
              throw new Error("Local model delegation blocked: the Serenity mTLS gateway is not ready. Direct Strata access is never used as a fallback.");
            }
            const providerPolicy = objectOrEmpty(options.providerPolicy)[chosen.provider] ?? {};
            const modelPolicy = objectOrEmpty(options.modelPolicy)[chosen.id] ?? {};
            const maxConcurrent = isLocal ? 1 : (modelPolicy.maxConcurrent ?? providerPolicy.maxConcurrent ?? 1);
            const purpose = input.task + ":" + chosen.id;
            const lease = isLocal
              ? await acquireSlot({
                  rootDirectory: defaultLeaseRoot(), slotPrefix: "local-subagent",
                  maxConcurrent: 1, signal, purpose,
                })
              : await acquireCloudSlot({
                  rootDirectory: defaultLeaseRoot(),
                  providerID: chosen.provider, providerMax: maxConcurrent,
                  globalMax: options.globalCloudConcurrency ?? 4,
                  signal, purpose,
                });
            let childID: string | undefined;
            let abortHandler: (() => void) | undefined;
            let remoteLease: any;
            let routeRegistration: any;
            let renewal: any;
            let promptAttempted = false;
            let completed = false;
            try {
              if (signal.aborted) throw abortError();
              const parentSession = await ctx.session.get({ sessionID: toolContext.sessionID });
              const childPermissions = buildChildPermissions(parentSession.permissions, { isLocal, dataClass });
              const child = await ctx.session.create({
                parentID: toolContext.sessionID,
                title: `SMO ${input.task}: ${chosen.modelName}`,
                agent: agent.id,
                model: { providerID: chosen.provider, id: chosen.modelID },
              });
              childID = child.id;
              // OpenCode V2 applies session-scoped permission overrides through
              // session.update. Narrow inherited permissions before prompting
              // the child, so it cannot use tools under the broader parent rules.
              await ctx.session.update({
                sessionID: childID,
                permissions: childPermissions,
              });

              if (isLocal) {
                remoteLease = await acquireRemoteAdmission({
                  relay: windowsRelay,
                  sessionID: childID,
                  modelID: chosen.modelID,
                  signal,
                  ttlSeconds: 90,
                });
                routeRegistration = modelRequestRouter.register(childID, {
                  providerID: chosen.provider,
                  modelID: chosen.modelID,
                  baseURL: windowsRelay.baseURL,
                  token: windowsRelay.token,
                  lease: remoteLease,
                });
                renewal = startRemoteLeaseRenewal({
                  relay: windowsRelay,
                  sessionID: childID,
                  initialLease: remoteLease,
                  ttlSeconds: 90,
                  renewEveryMs: 30000,
                  updateLease: (nextLease: any) => routeRegistration.updateLease(nextLease),
                  onFailure: async (error: unknown) => {
                    console.error(
                      "SMO remote admission renewal failed; interrupting the child: " +
                      (error instanceof Error ? error.message : String(error)),
                    );
                    await ctx.session.interrupt({ sessionID: childID!, resume: false }).catch(() => undefined);
                  },
                });
              }

              abortHandler = () => {
                void ctx.session.interrupt({ sessionID: childID!, resume: false }).catch(() => undefined);
              };
              signal.addEventListener("abort", abortHandler, { once: true });
              if (signal.aborted) throw abortError();

              promptAttempted = true;

              await ctx.session.prompt({ sessionID: childID, text: input.prompt });
              await ctx.session.wait({ sessionID: childID });
              if (signal.aborted) throw abortError();
              if (renewal?.failure) {
                throw new Error("Remote admission renewal failed; child output is not accepted as a successful delegated result");
              }

              const childContext = await ctx.session.context({ sessionID: childID });
              const output = extractAssistantText(childContext);
              completed = true;
              return {
                content: output || `Child session ${childID} completed. Its transcript is available in the linked child session.`,
                metadata: {
                  childSessionID: childID,
                  model: chosen.id,
                  billing: chosen.billing,
                  task: input.task,
                  agent: agent.id,
                  qualityScore: selected.taskScore,
                  routingScore: selected.score,
                  localLease: isLocal,
                },
              };
            } finally {
              if (abortHandler) signal.removeEventListener("abort", abortHandler);
              if (childID && !promptAttempted) {
                // A child created but never prompted is not allowed to outlive
                // its admission; remove it and release any grant below.
                await ctx.session.remove({ sessionID: childID }).catch(() => undefined);
              } else if (childID && !completed) {
                // Never release either local or authoritative admission until
                // OpenCode confirms that the child has reached a terminal state.
                const drained = await drainChildBeforeLeaseRelease(ctx.session, childID);
                if (!drained) {
                  retainedConcurrencyLeases.set(childID, {
                    lease, remoteLease, routeRegistration, renewal,
                  });
                  // Keep the route hook and heartbeat alive. Plugin cleanup
                  // detects this route and refuses to remove the safety hook.
                  throw new Error("Child termination is unconfirmed; local and remote admission retained. Owner recovery is required.");
                }
              }

              if (renewal) await renewal.stop();
              if (routeRegistration) routeRegistration.dispose();

              if (remoteLease && childID) {
                const finalLease = renewal?.lease ?? remoteLease;
                try {
                  await releaseRemoteAdmission({
                    relay: windowsRelay,
                    sessionID: childID,
                    lease: finalLease,
                  });
                } catch (error) {
                  retainedConcurrencyLeases.set(childID, { lease, remoteLease: finalLease });
                  throw new Error(
                    "Child is stopped but Serenity lease release was not confirmed; local slot retained. Owner recovery is required: " +
                    (error instanceof Error ? error.message : String(error)),
                  );
                }
              }

              await lease.release();
            }
          } catch (cause) {
            throw new ToolError({
              message: cause instanceof Error ? cause.message : String(cause),
            });
          }
        },
      });
      });
    } catch (error) {
      await modelRequestHookRegistration?.dispose?.();
      await addSkill.dispose();
      try { await windowsRelay?.stop(); } catch {}
      throw error;
    }
    registrations.push(addTool);

    return async () => {
      await addTool.dispose();
      if (modelRequestRouter.size > 0) {
        await addSkill.dispose();
        console.error(
          "SMO cleanup retained the model.request safety hook and mTLS relay because one or more admitted child sessions have not been confirmed drained.",
        );
        return;
      }
      await modelRequestHookRegistration?.dispose?.();
      await addSkill.dispose();
      await windowsRelay?.stop();
    };
  },
});

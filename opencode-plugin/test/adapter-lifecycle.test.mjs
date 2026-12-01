import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/index.js";

function inertContext(options = {}) {
  const calls = [];
  const ctx = new Proxy({
    app: { version: "2.4.2" },
    options,
  }, {
    get(target, key) {
      if (key in target) return target[key];
      return () => { calls.push(String(key)); throw new Error("unexpected host API call: " + String(key)); };
    },
  });
  return { ctx, calls };
}

test("disabled plugin setup is completely inert", async () => {
  const { ctx, calls } = inertContext({ enabled: false });
  const cleanup = await plugin.setup(ctx);
  assert.equal(cleanup, undefined);
  assert.deepEqual(calls, []);
});

test("missing enabled flag defaults to inert", async () => {
  const { ctx, calls } = inertContext({});
  const cleanup = await plugin.setup(ctx);
  assert.equal(cleanup, undefined);
  assert.deepEqual(calls, []);
});

test("unsupported OpenCode host version fails closed before registrations", async () => {
  const calls = [];
  const ctx = {
    app: { version: "2.2.0" },
    options: { enabled: true },
    skill: { transform: async () => { calls.push("skill"); throw new Error("must not register"); } },
    tool: { transform: async () => { calls.push("tool"); throw new Error("must not register"); } },
  };
  const cleanup = await plugin.setup(ctx);
  assert.equal(cleanup, undefined);
  assert.deepEqual(calls, []);
});

test("enabled setup registers skills, removes native delegation paths, and disposes cleanly", async () => {
  const skills = [];
  const tools = [];
  const removedTools = [];
  const disposed = [];
  const modelHooks = [];
  const ctx = {
    app: { version: "2.4.2" },
    options: { enabled: true },
    session: {
      hook: async (name, callback) => {
        assert.equal(name, "model.request");
        modelHooks.push(callback);
        return { dispose: async () => disposed.push("model.request") };
      },
    },
    agent: { get: async ({ agentID }) => ({ id: agentID, mode: "subagent" }) },
    skill: {
      transform: async (callback) => {
        callback({ add: (skill) => skills.push(skill) });
        return { dispose: async () => disposed.push("skills") };
      },
    },
    tool: {
      transform: async (callback) => {
        callback({
          add: (tool) => tools.push(tool),
          remove: (id) => removedTools.push(id),
        });
        return { dispose: async () => disposed.push("tools") };
      },
    },
  };
  const cleanup = await plugin.setup(ctx);
  assert.equal(typeof cleanup, "function");
  assert.deepEqual(skills.map((skill) => skill.id).sort(), [
    "smo-model-orchestration",
    "smo-provider-research",
    "smo-subagent-concurrency",
  ]);
  assert.ok(skills.every((skill) => skill.autoinvoke === false && skill.content.length > 0));
  assert.equal(tools.length, 1);
  assert.equal(modelHooks.length, 1);
  assert.equal(typeof modelHooks[0], "function");
  assert.equal(tools[0].name, "orchestrate_delegate");
  assert.deepEqual(removedTools, ["task", "subagent"]);
  assert.equal(typeof tools[0].execute, "function");
  await assert.rejects(
    tools[0].execute(
      { task: "research", prompt: "nested attempt" },
      { signal: new AbortController().signal, agent: "general" },
    ),
    /Nested delegation is disabled/,
  );
  await cleanup();
  assert.deepEqual(disposed, ["tools", "model.request", "skills"]);
});

test("tool registration failure rolls back the already-registered skills", async () => {
  const disposed = [];
  const ctx = {
    app: { version: "2.4.2" },
    options: { enabled: true },
    skill: {
      transform: async () => ({ dispose: async () => disposed.push("skills") }),
    },
    tool: {
      transform: async () => { throw new Error("simulated tool registry failure"); },
    },
  };
  await assert.rejects(plugin.setup(ctx), /simulated tool registry failure/);
  assert.deepEqual(disposed, ["skills"]);
});

test("undefined plugin options also default to inert", async () => {
  const { ctx, calls } = inertContext();
  ctx.options = undefined;
  const cleanup = await plugin.setup(ctx);
  assert.equal(cleanup, undefined);
  assert.deepEqual(calls, []);
});

import test from "node:test";
import assert from "node:assert/strict";
import { buildChildPermissions, SECRET_DENY_RULES } from "../core/child-permissions.mjs";

test("local child preserves parent rules and appends secret-file denies", () => {
  const parent = [{ action: "read", resource: "*", effect: "allow" }];
  const result = buildChildPermissions(parent, { isLocal: true, dataClass: "internal" });
  assert.deepEqual(result[0], parent[0]);
  assert.ok(result.some((rule) => rule.action === "read" && rule.resource === "*.env" && rule.effect === "deny"));
  assert.equal(result.some((rule) => rule.action === "*" && rule.effect === "deny"), false);
});
test("public cloud child receives a final deny-all rule", () => {
  const result = buildChildPermissions([{ action: "*", resource: "*", effect: "allow" }], {
    isLocal: false, dataClass: "public",
  });
  assert.deepEqual(result.at(-1), { action: "*", resource: "*", effect: "deny" });
});
test("internal cloud child asks before shell execution", () => {
  const result = buildChildPermissions([], { isLocal: false, dataClass: "internal" });
  assert.deepEqual(result.at(-1), { action: "bash", resource: "*", effect: "ask" });
});
test("secret file rules are always appended, including public cloud", () => {
  const result = buildChildPermissions([], { isLocal: false, dataClass: "public" });
  assert.ok(result.length > SECRET_DENY_RULES.length);
  assert.ok(result.slice(0, -1).some((rule) => rule.resource === "*.pem" && rule.effect === "deny"));
});
test("malformed inherited permissions fail closed", () => {
  assert.throws(() => buildChildPermissions("allow-all", { isLocal: true, dataClass: "internal" }), /must be an array/);
  assert.throws(() => buildChildPermissions([null], { isLocal: true, dataClass: "internal" }), /malformed/);
  assert.throws(() => buildChildPermissions([], { isLocal: false, dataClass: "unknown" }), /invalid owner-assigned/);
});

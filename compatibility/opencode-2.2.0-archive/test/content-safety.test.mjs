import test from "node:test";
import assert from "node:assert/strict";
import { containsPotentialSecret } from "../core/content-safety.mjs";

test("detects PEM private keys", () => {
  assert.equal(containsPotentialSecret("-----BEGIN " + "PRIVATE KEY-----\nredacted"), true);
});
test("detects common provider and source-control token shapes", () => {
  assert.equal(containsPotentialSecret("ghp_" + "a".repeat(32)), true);
  assert.equal(containsPotentialSecret("sk-" + "b".repeat(32)), true);
  assert.equal(containsPotentialSecret("AKIA1234567890ABCD12"), true);
});
test("detects credential assignments", () => {
  assert.equal(containsPotentialSecret("api_key = abcdefghijklmnop"), true);
  assert.equal(containsPotentialSecret("password: thisIsNotARealPassword123"), true);
});
test("ordinary public research text is not blocked", () => {
  assert.equal(containsPotentialSecret("Compare the published model context windows and benchmark results."), false);
});
test("invalid input fails closed", () => {
  assert.throws(() => containsPotentialSecret(null), /must be a string/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { compatibilityMessage, isSupportedOpenCodeVersion, SUPPORTED_OPENCODE_VERSION } from "../core/host-compatibility.mjs";

test("exact OpenCode v2.4.2 host is accepted", () => {
  assert.equal(SUPPORTED_OPENCODE_VERSION, "2.4.2");
  assert.equal(isSupportedOpenCodeVersion("2.4.2"), true);
});
test("unknown, older and newer host versions fail closed", () => {
  for (const version of [undefined, null, "", "2.1.9", "2.2.0", "2.4.3", "3.0.0"])
    assert.equal(isSupportedOpenCodeVersion(version), false);
});
test("compatibility diagnostic names detected and required versions", () => {
  assert.match(compatibilityMessage("2.4.3"), /requires OpenCode 2.4.2; detected 2.4.3/);
});

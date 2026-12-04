import assert from "node:assert/strict";
import test from "node:test";
import { readIdentity } from "./read-identity.mjs";

const sha = "a".repeat(40);
const identity = { sha, version: "1.0.0", runId: "47217732864", attempt: "1" };
const read = (value) => readIdentity(JSON.stringify(value), "47217732864", "1");

test("use the resolver's identity for this attempt without workflow outputs", () => {
  assert.deepEqual(read(identity), { sha, version: "1.0.0" });
});

test("reject another workflow run or attempt", () => {
  assert.throws(() => read({ ...identity, runId: "42" }), /this workflow run and attempt/u);
  assert.throws(() => read({ ...identity, attempt: "2" }), /this workflow run and attempt/u);
});

test("reject missing, malformed, or multiline resolver fields", () => {
  for (const bad of [{ sha: "" }, { sha: "main" }, { sha: sha + "\n" }, { version: "" }, { version: "1.0.0\nsha=other" }]) {
    assert.throws(() => read({ ...identity, ...bad }), /Invalid Hamstr commit or version/u);
  }
  assert.throws(() => readIdentity("", "47217732864", "1"), SyntaxError);
});

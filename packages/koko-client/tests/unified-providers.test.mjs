import assert from "node:assert/strict";
import test from "node:test";
import { savedProvider, selectableProviders } from "../src/unifiedProviders.ts";

const entry = (kind, available = true) => ({ kind, available });
const kinds = (list) => list.map((provider) => provider.kind);

test("Cursor is offered as Grok Build once Grok Build is installed", () => {
  const all = [entry("codex"), entry("cursor"), entry("grok-build")];
  assert.deepEqual(kinds(selectableProviders(all)), ["codex", "grok-build"]);
  assert.deepEqual(kinds(selectableProviders(all, "cursor")), ["codex", "cursor", "grok-build"], "a chat on Cursor keeps its agent");
});

test("a working Cursor stays until Grok Build is installed, a missing one does not", () => {
  assert.deepEqual(kinds(selectableProviders([entry("cursor"), entry("grok-build", false)])), ["cursor", "grok-build"]);
  assert.deepEqual(kinds(selectableProviders([entry("cursor", false), entry("grok-build", false)])), ["grok-build"]);
  assert.deepEqual(kinds(selectableProviders([entry("cursor")])), ["cursor"], "a daemon from before Grok Build");
});

test("a choice saved as Cursor means Grok Build when Cursor is not listed", () => {
  const listed = [entry("codex"), entry("grok-build")];
  assert.equal(savedProvider(listed, "cursor")?.kind, "grok-build");
  assert.equal(savedProvider(listed, "codex")?.kind, "codex");
  assert.equal(savedProvider(listed, "pi"), undefined);
  assert.equal(savedProvider([entry("cursor"), ...listed], "cursor")?.kind, "cursor");
});

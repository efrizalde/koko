import assert from "node:assert/strict";
import test from "node:test";
import { parsePromptLink, promptLinkHref } from "../src/promptLinks.ts";
import { chatLink } from "../src/chatLinks.ts";

test("prompt links round trip and only prefill", () => {
  const href = promptLinkHref({ text: "Fix the flaky test", repo: "koko", provider: "codex", model: "gpt-5", pullRequest: "efrizalde/koko#45" });
  assert.deepEqual(parsePromptLink(href), {
    text: "Fix the flaky test", repo: "koko", provider: "codex", model: "gpt-5",
    pullRequest: "efrizalde/koko#45", removedInvisible: 0,
  });
  assert.equal(chatLink(href).kind, "prompt");
});

test("invisible characters are stripped and counted, dangerous parameters ignored", () => {
  const parsed = parsePromptLink("koko://prompt?text=hi%E2%80%8Bthere%E2%80%AE&permission=full-access&branch=main&worktree=1&send=1");
  assert.equal(parsed.text, "hithere");
  assert.equal(parsed.removedInvisible, 2);
  assert.deepEqual(Object.keys(parsed).sort(), ["model", "provider", "pullRequest", "removedInvisible", "repo", "text"]);
});

test("unknown hosts and empty prompts are refused", () => {
  for (const href of ["koko://evil?text=hi", "koko://prompt", "koko://prompt?text=%20", "https://example.com/?text=hi", "koko://prompt/extra?text=hi"])
    assert.equal(parsePromptLink(href), null, href);
  assert.deepEqual(chatLink("koko://evil?text=hi"), { kind: "unsupported" });
});

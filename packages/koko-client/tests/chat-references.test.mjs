import test from "node:test";
import assert from "node:assert/strict";
import { createComposerThreadReference, threadReferencePart } from "../src/threadReferences.ts";
import { buildStructuredTextParts, partToken, structuredSegments } from "../src/composerTokens.ts";

const firstThread = { id: "thread-one", project_id: "project-one", title: "Authentication decisions" };
const provider = {
  kind: "claude-code", available: true, instances: ["default", "team"],
  supported_permission_modes: ["supervised", "full-access"], models: [{ id: "model", efforts: ["medium"] }],
};
const input = { projectId: "project-one", provider, model: "model", effort: "medium" };

test("thread picker identity survives matching titles and a title refresh", () => {
  const first = createComposerThreadReference(firstThread, []);
  const second = createComposerThreadReference({ ...firstThread, id: "thread-two" }, [first], "Koko");
  const third = createComposerThreadReference({ ...firstThread, id: "thread-three" }, [first, second], "Koko");
  assert.equal(new Set([first.token, second.token, third.token]).size, 3);
  assert.equal(createComposerThreadReference({ ...firstThread, title: "Renamed" }, [first]), first);
  const text = `Compare ${first.token} with ${second.token} and ${third.token}.`;
  const parts = buildStructuredTextParts(text, new Set(), [], [first, second, third]);
  assert.deepEqual(parts.filter((part) => part.type === "thread_reference").map((part) => part.thread_id), ["thread-one", "thread-two", "thread-three"]);
  assert.equal(structuredSegments(text, new Set(), [], [first, second, third]).map((part) => part.text).join(""), text);
  assert.equal(text.includes(firstThread.id), false);
});

test("unselected or ambiguous thread text remains plain text", () => {
  const first = createComposerThreadReference(firstThread, []);
  assert.deepEqual(buildStructuredTextParts(first.token, new Set(), []), [{ type: "text", text: first.token }]);
  const conflicting = { token: first.token, part: { ...first.part, thread_id: "other" } };
  assert.deepEqual(buildStructuredTextParts(first.token, new Set(), [], [first, conflicting]), [{ type: "text", text: first.token }]);
  assert.deepEqual(buildStructuredTextParts(`${first.token}suffix`, new Set(), [], [first]), [{ type: "text", text: `${first.token}suffix` }]);
});

test("quoted titles keep surrounding instructions and other attachments intact", () => {
  const reference = createComposerThreadReference({ ...firstThread, title: 'Fix "UI" [draft]\nnotes' }, []);
  const text = `Read ${reference.token}, then inspect @README.md.`;
  const parts = buildStructuredTextParts(text, new Set(["README.md"]), [], [reference]);
  assert.deepEqual(parts.map((part) => part.type), ["text", "thread_reference", "text", "file_mention", "text"]);
  assert.equal(parts[1].title, 'Fix "UI" [draft] notes');
  assert.equal(partToken(threadReferencePart(firstThread)), '@"Authentication decisions"');
});

import { threadAgeLabel, threadAgentLabel, threadCopyReference, threadLinksInText } from "../src/threadReferences.ts";

const ID = "0193a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b";

test("thread parts snapshot the agent and folder at pick time", () => {
  const part = threadReferencePart({
    id: ID,
    project_id: "project-one",
    title: "Login work",
    provider: { kind: "claude-code", instance: "default" },
    model: "opus",
    cwd: "/work/app",
  });
  assert.deepEqual(part, {
    type: "thread_reference",
    thread_id: ID,
    title: "Login work",
    project_id: "project-one",
    agent: "Claude Code · opus",
    folder: "/work/app",
  });
  assert.equal(threadAgentLabel({ provider: { kind: "codex" } }), "Codex");
  const now = Date.parse("2026-12-11T12:00:00Z");
  assert.equal(threadAgeLabel("2026-12-11T11:59:30Z", now), "now");
  assert.equal(threadAgeLabel("2026-12-11T10:00:00Z", now), "2h");
  assert.equal(threadAgeLabel("2026-12-08T12:00:00Z", now), "3d");
  assert.equal(threadAgeLabel("not a date", now), "");
});

test("copy reference carries title, folder, agent and link", () => {
  const text = threadCopyReference(
    { id: ID, title: "Login work", provider: { kind: "claude-code" }, model: "opus", cwd: "/work/app" },
    "machine-1",
  );
  assert.equal(
    text,
    `“Login work” (thread ${ID})\nFolder: /work/app\nAgent: Claude Code · opus\nkoko://thread/machine-1/${ID}`,
  );
});

test("pasted thread links are found in every copied shape", () => {
  const copied = threadCopyReference({ id: ID, title: "Login work", provider: { kind: "codex" }, cwd: "/work/app" }, "machine-1");
  const [block] = threadLinksInText(`before\n${copied}\nafter`);
  assert.equal(block.threadId, ID);
  assert.equal(block.machineId, "machine-1");
  assert.equal(block.title, "Login work");
  assert.equal(block.folder, "/work/app");
  assert.equal(block.agent, "Codex");
  assert.equal(`before\n${copied}\nafter`.slice(block.start, block.end), copied);

  // The same block with Windows line ends is still one link, with nothing left above it.
  const windows = copied.replaceAll("\n", "\r\n");
  const [crlf] = threadLinksInText(windows);
  assert.deepEqual([crlf.title, crlf.folder, crlf.agent], ["Login work", "/work/app", "Codex"]);
  assert.equal(windows.slice(crlf.start, crlf.end), windows);

  const [bare] = threadLinksInText(`see koko://thread/${ID} please`);
  assert.deepEqual([bare.threadId, bare.title], [ID, undefined]);
  const [markdown] = threadLinksInText(`[From Login work](koko://thread/${ID})`);
  assert.equal(markdown.title, "Login work");
  assert.deepEqual(threadLinksInText("koko://thread/not-a-uuid"), []);
  assert.deepEqual(threadLinksInText("no links here"), []);
});

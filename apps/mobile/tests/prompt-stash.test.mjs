import assert from "node:assert/strict";
import test from "node:test";
import {
  addStashEntry,
  parsePromptStash,
  PROMPT_STASH_LIMIT,
  removeStashEntry,
  restoreStashEntry,
  serializePromptStash,
  stashAttachmentAction,
  stashNewestFirst,
  stashPreview,
} from "../src/state/promptStashModel.ts";

const entry = (id, patch = {}) => ({
  id,
  at: "2026-01-01T00:00:00.000Z",
  text: `prompt ${id}`,
  attachments: [],
  selectedParts: [],
  owner: {},
  ...patch,
});

test("a stashed prompt round-trips text, mention chips and attachments with labels", () => {
  const held = entry("a", {
    text: 'fix @src/app.ts for @"Fix login" with @image1',
    attachments: [
      {
        part: {
          type: "attachment",
          asset_id: "asset-1",
          name: "shot.png",
          media_type: "image/png",
          size: 42,
        },
        label: "image1",
        borrowed: true,
      },
    ],
    selectedParts: [
      { type: "file_mention", path: "src/app.ts" },
      {
        type: "mention",
        name: "login-task",
        path: "tasks/login",
        display_name: "Fix login",
      },
      { type: "skill", name: "review", path: "/skills/review" },
      {
        type: "thread_reference",
        thread_id: "thread-1",
        title: "Plan",
        project_id: null,
      },
      {
        type: "pull_request_reference",
        owner: "acme",
        repo: "app",
        number: 42,
        url: "https://github.com/acme/app/pull/42",
        title: "Fix login",
        project_id: null,
      },
    ],
    owner: { threadId: "thread-9" },
    machineId: "machine-a",
    threadId: "thread-9",
  });
  assert.deepEqual(parsePromptStash(serializePromptStash([held])), [held]);
});

test("entries list newest first and delete by id", () => {
  const entries = [entry("a"), entry("b"), entry("c")];
  assert.deepEqual(
    stashNewestFirst(entries).map((held) => held.id),
    ["c", "b", "a"],
  );
  assert.deepEqual(
    removeStashEntry(entries, "b").map((held) => held.id),
    ["a", "c"],
  );
  assert.deepEqual(removeStashEntry(entries, "gone"), entries);
});

test("undoing a discard restores the exact prior place", () => {
  const entries = [entry("a"), entry("b"), entry("c")];
  const held = removeStashEntry(entries, "b");
  assert.deepEqual(
    restoreStashEntry(held, entry("b"), 1).map((item) => item.id),
    ["a", "b", "c"],
  );
  // A place past the end clamps, and an id already held never duplicates.
  assert.deepEqual(
    restoreStashEntry(held, entry("b"), 99).map((item) => item.id),
    ["a", "c", "b"],
  );
  assert.deepEqual(
    restoreStashEntry(entries, entry("b"), 0).map((item) => item.id),
    ["a", "b", "c"],
  );
  // A stash that filled while the toast was up refuses, dropping nothing.
  const full = Array.from({ length: PROMPT_STASH_LIMIT }, (_, i) => entry(`e${i}`));
  assert.equal(restoreStashEntry(full, entry("b"), 0), null);
});

test("a full stash refuses instead of dropping the oldest", () => {
  let entries = [];
  for (let i = 0; i < PROMPT_STASH_LIMIT; i++) {
    entries = addStashEntry(entries, entry(`e${i}`));
    assert.notEqual(entries, null);
  }
  assert.equal(addStashEntry(entries, entry("overflow")), null);
  assert.equal(entries.length, PROMPT_STASH_LIMIT);
  assert.equal(entries[0].id, "e0");
  const room = removeStashEntry(entries, "e0");
  assert.equal(addStashEntry(room, entry("overflow")).at(-1).id, "overflow");
  // Re-adding an id already held never duplicates it.
  assert.equal(addStashEntry(room, entry("e1")).length, room.length);
});

test("unreadable stored data drops bad entries instead of losing the stash", () => {
  assert.deepEqual(parsePromptStash(null), []);
  assert.deepEqual(parsePromptStash("not json"), []);
  assert.deepEqual(parsePromptStash('{"version":1}'), []);
  assert.deepEqual(parsePromptStash("42"), []);
  const mixed = JSON.stringify({
    version: 1,
    entries: [
      entry("good"),
      entry("good"),
      { id: "no-text", at: "2026-01-01T00:00:00.000Z" },
      entry("bad-attachment", {
        attachments: [{ part: { type: "attachment", name: "x.png" }, label: "image1" }],
      }),
      entry("bad-label", {
        attachments: [
          {
            part: {
              type: "attachment",
              asset_id: "asset-1",
              name: "x.png",
              media_type: "image/png",
              size: 1,
            },
            label: "photo1",
          },
        ],
      }),
      entry("system-part", {
        selectedParts: [{ type: "system_row", kind: "schedule", text: "Scheduled" }],
      }),
      entry("empty", { text: "   " }),
      entry("also-good", { text: "", attachments: [
        {
          part: {
            type: "attachment",
            asset_id: "asset-2",
            name: "log.txt",
            media_type: "text/plain",
            size: 3,
          },
          label: "file1",
        },
      ] }),
      "prompt",
      null,
    ],
  });
  assert.deepEqual(
    parsePromptStash(mixed).map((held) => held.id),
    ["good", "also-good"],
  );
});

test("a stored list longer than the bound keeps its newest entries", () => {
  const entries = Array.from({ length: PROMPT_STASH_LIMIT + 5 }, (_, i) => entry(`e${i}`));
  const parsed = parsePromptStash(JSON.stringify(entries));
  assert.equal(parsed.length, PROMPT_STASH_LIMIT);
  assert.equal(parsed[0].id, "e5");
  assert.equal(parsed.at(-1).id, `e${PROMPT_STASH_LIMIT + 4}`);
});

test("the preview names the prompt or its files", () => {
  assert.equal(stashPreview(entry("a", { text: "  fix   the\nlogin  " })), "fix the login");
  const files = entry("b", {
    text: "",
    attachments: [
      {
        part: {
          type: "attachment",
          asset_id: "asset-1",
          name: "log.txt",
          media_type: "text/plain",
          size: 1,
        },
        label: "file1",
      },
    ],
  });
  assert.equal(stashPreview(files), "log.txt");
  assert.equal(stashPreview(entry("c", { text: "x".repeat(100) })).length, 80);
  const family = "👨‍👩‍👧‍👦";
  assert.equal(stashPreview(entry("d", { text: family.repeat(40) })), family.repeat(40));
  assert.equal(
    stashPreview(entry("e", { text: `${"a".repeat(78)}${family}bc` })),
    `${"a".repeat(78)}${family}…`,
  );
});

test("attachments verify in place on the same machine and transfer across machines", () => {
  assert.equal(stashAttachmentAction("machine-a", "machine-a"), "verify");
  assert.equal(stashAttachmentAction("machine-a", "machine-b"), "transfer");
  // An unnamed side verifies: the existence check still catches an upload
  // that is not on the machine the draft sends to.
  assert.equal(stashAttachmentAction(undefined, "machine-b"), "verify");
  assert.equal(stashAttachmentAction("machine-a", undefined), "verify");
  assert.equal(stashAttachmentAction(undefined, undefined), "verify");
});

test("a folded large paste rides the stash, paste-only drafts included", () => {
  const paste = {
    id: "paste-a",
    name: "pasted-text.txt",
    text: "first log line\nsecond log line",
    bytes: 30,
    lines: 2,
    at: 0,
  };
  const only = entry("only", { text: "", foldedPastes: [paste] });
  assert.deepEqual(parsePromptStash(serializePromptStash([only])), [only]);
  assert.equal(stashPreview(only), "pasted-text.txt");
  // Anchored in surrounding text, the anchor and the chip come back whole.
  const anchored = entry("anchored", {
    text: "look at this log please",
    foldedPastes: [{ ...paste, at: 13 }],
  });
  assert.deepEqual(parsePromptStash(serializePromptStash([anchored])), [anchored]);
  assert.equal(stashPreview(anchored), "look at this log please");
  // Entries stashed before folded pastes rode the stash still parse as-is.
  assert.deepEqual(parsePromptStash(serializePromptStash([entry("old")])), [entry("old")]);
});

test("a stored folded paste is re-measured and its anchor clamped", () => {
  const stored = entry("stored", {
    text: "short",
    foldedPastes: [
      {
        id: "paste-a",
        name: "pasted-text.txt",
        text: "é\nline",
        bytes: 999,
        lines: 99,
        at: 500,
      },
    ],
  });
  const [parsed] = parsePromptStash(JSON.stringify([stored]));
  // 'é' is two UTF-8 bytes; the stored size and line count are not trusted.
  assert.equal(parsed.foldedPastes[0].bytes, 7);
  assert.equal(parsed.foldedPastes[0].lines, 2);
  assert.equal(parsed.foldedPastes[0].at, 5);
});

test("a broken folded paste drops its entry instead of restoring short", () => {
  const paste = {
    id: "paste-a",
    name: "pasted-text.txt",
    text: "log",
    bytes: 3,
    lines: 1,
    at: 0,
  };
  const mixed = JSON.stringify([
    entry("good", { text: "", foldedPastes: [paste] }),
    entry("no-text-in-paste", { foldedPastes: [{ ...paste, text: "" }] }),
    entry("no-anchor", { foldedPastes: [{ ...paste, at: "here" }] }),
    entry("duplicate-chip", {
      foldedPastes: [paste, { ...paste, name: "pasted-text-2.txt" }],
    }),
    entry("not-a-list", { foldedPastes: paste }),
  ]);
  assert.deepEqual(
    parsePromptStash(mixed).map((held) => held.id),
    ["good"],
  );
});

import { makeQuoteChip } from "../src/state/quoteChipsModel.ts";

test("a stashed draft carries its quote chips and comments, even with no text", () => {
  const chip = {
    ...makeQuoteChip("the cache is warm", {
      threadId: "thread-1",
      seq: 7,
      messageId: "msg-7",
      turnId: "turn-7",
      role: "assistant",
      projectId: "project-1",
    }),
    comment: "this claim is wrong",
  };
  const held = entry("quotes", { text: "", quoteChips: [chip] });
  const restored = parsePromptStash(serializePromptStash([held]));
  assert.deepEqual(restored[0].quoteChips, [chip]);
  assert.equal(stashPreview(restored[0]), "the cache is warm");
  // Entries stashed before chips rode the stash still restore, chipless.
  const older = parsePromptStash(
    JSON.stringify({ version: 1, entries: [entry("older", { text: "hi" })] }),
  );
  assert.equal(older[0].quoteChips, undefined);
  // A broken chip drops alone; the entry and its text survive.
  const broken = parsePromptStash(
    JSON.stringify({
      version: 1,
      entries: [entry("broken", { text: "hi", quoteChips: [{ id: "x" }, chip] })],
    }),
  );
  assert.deepEqual(broken[0].quoteChips, [chip]);
});

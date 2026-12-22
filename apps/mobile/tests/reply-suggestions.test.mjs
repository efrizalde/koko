import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PROFILE_RECENT,
  MAX_REPLY_SUGGESTIONS,
  MAX_SUGGESTION_CHARS,
  deriveReplySuggestions,
  emptyReplyStyleProfile,
  isSuggestionStale,
  learnReplyStyleFromBlocks,
  learnReplyStyleSample,
  liveReplySuggestions,
  parseReplyStyleProfile,
  connectedReplyTarget,
  parseReplyModel,
  replySuggestionsFor,
} from "../src/state/replySuggestionsModel.ts";

const at = "2026-12-20T10:00:00Z";
const user = (id, text, seq = 1) => ({
  kind: "user",
  id,
  seq,
  message: { parts: [{ type: "text", text }] },
});
const assistant = (id, text, extra = {}, seq = 2) => ({
  kind: "assistant",
  id,
  seq,
  text,
  complete: true,
  origin: { kind: "root" },
  ...extra,
});
const turnEnd = (id, seq = 3) => ({ kind: "turn_end", id, seq });

const texts = (result) => result?.suggestions.map((s) => s.text) ?? [];
const input = (blocks, extra = {}) => ({
  threadId: "thread-1",
  title: "Fix login",
  status: "idle",
  lastSeq: 10,
  blocks,
  ...extra,
});

test("a yes/no assistant question gets 2-4 distinct answers", () => {
  const result = deriveReplySuggestions(
    input([user("u1", "Please fix the broken login flow now."), assistant("a1", "The parser is fixed. Should I proceed to update the docs?")]),
  );
  assert.ok(result);
  const values = texts(result);
  assert.ok(values.length >= 2 && values.length <= 4);
  assert.equal(new Set(values.map((v) => v.toLowerCase())).size, values.length);
  assert.ok(values.some((v) => /yes/i.test(v)));
  assert.ok(values.some((v) => /no/i.test(v)));
  assert.equal(result.anchor.threadId, "thread-1");
  assert.equal(result.anchor.lastSeq, 10);
});

test("a choice question becomes the two offered options plus an either reply", () => {
  const tabs = deriveReplySuggestions(
    input([assistant("a1", "Do you want me to use tabs or spaces for the formatter?")]),
  );
  assert.deepEqual(texts(tabs).slice(0, 2), ["Use tabs", "Use spaces"]);
  const color = deriveReplySuggestions(input([assistant("a1", "Which color, red or blue?")]));
  assert.deepEqual(texts(color).slice(0, 2), ["Use red", "Use blue"]);
  const verbs = deriveReplySuggestions(
    input([assistant("a1", "Should I fix the failing tests or update the docs?")]),
  );
  assert.deepEqual(texts(verbs).slice(0, 2), ["Fix the failing tests", "Update the docs"]);
});

test("numbered choices in the reply are picked up", () => {
  const result = deriveReplySuggestions(
    input([
      assistant(
        "a1",
        "Which option do you prefer?\n1. Keep the current cache\n2. Add a TTL cache\n3. Remove the cache",
      ),
    ]),
  );
  const values = texts(result);
  assert.deepEqual(values.slice(0, 3), ["Keep the current cache", "Add a TTL cache", "Remove the cache"]);
});

test("completion cues produce tailored follow-ups", () => {
  const failed = deriveReplySuggestions(
    input([user("u1", "Run the tests"), assistant("a1", "Two tests failed in the parser suite.")]),
  );
  assert.match(texts(failed).join(" | "), /Fix the failing tests/);
  const passed = deriveReplySuggestions(
    input([user("u1", "Fix the parser"), assistant("a1", "Updated the parser and all tests passed.")]),
  );
  assert.match(texts(passed).join(" | "), /Show me the diff/);
  const pr = deriveReplySuggestions(
    input([user("u1", "Open a PR"), assistant("a1", "Opened PR #42 with the fix.")]),
  );
  assert.match(texts(pr).join(" | "), /Review the PR/);
});

test("Indonesian questions and threads answer in Indonesian", () => {
  const result = deriveReplySuggestions(
    input(
      [
        user("u1", "tolong perbaiki bug login ini"),
        assistant("a1", "Tes sudah selesai. Semua tes lulus."),
      ],
      { title: "Perbaiki login" },
    ),
  );
  const values = texts(result);
  assert.ok(values.length >= 2);
  assert.match(values.join(" | "), /tampilkan diff-nya/);
  assert.match(values.join(" | "), /commit perubahan ini/);

  const question = deriveReplySuggestions(
    input([user("u1", "Tolong periksa perubahan ini dulu ya"), assistant("a1", "Should I proceed?")]),
  );
  assert.deepEqual(texts(question).slice(0, 3), ["Ya, lanjut", "Belum, tunggu dulu", "Saya cek dulu"]);
});

test("suggestions follow the reader's casing and terminal punctuation", () => {
  const lower = deriveReplySuggestions(
    input([user("u1", "fix the login bug"), assistant("a1", "Should I proceed?")]),
  );
  assert.deepEqual(texts(lower).slice(0, 3), ["yes", "no", "let me check"]);

  const punctuated = deriveReplySuggestions(
    input([
      user("u1", "Please fix the broken login flow now."),
      assistant("a1", "Should I proceed to update the docs?"),
    ]),
  );
  assert.deepEqual(texts(punctuated).slice(0, 3), ["Yes, go ahead.", "No, not right now.", "Let me check first."]);

  const upper = deriveReplySuggestions(
    input([user("u1", "FIX THE LOGIN BUG"), assistant("a1", "Should I proceed?")]),
  );
  assert.ok(texts(upper).every((value) => value === value.toUpperCase()));
});

test("personalization learns allowlisted short phrases and can be disabled", () => {
  let profile = emptyReplyStyleProfile();
  for (let i = 0; i < 4; i++) {
    profile = learnReplyStyleSample(profile, "sounds good", `k${i}`, i);
  }
  const personalized = deriveReplySuggestions(
    input([assistant("a1", "Should I proceed?")]),
    { personalization: true, profile },
  );
  assert.ok(texts(personalized).includes("sounds good"));

  const plain = deriveReplySuggestions(
    input([assistant("a1", "Should I proceed?")]),
    { personalization: false, profile },
  );
  assert.ok(!texts(plain).includes("sounds good"));
  assert.ok(texts(plain).includes("Yes, go ahead"));
});

test("style learning is bounded, deduplicated, local-only aggregates, and resettable", () => {
  const blocks = [
    user("u1", "fix the login bug", 1),
    user("u2", "please update the tests now", 2),
    { kind: "user", id: "u3", seq: 3, message: { parts: [{ type: "image", data: "x" }] } },
    user("u4", "```js\nconst secret = 1;\n```", 4),
    user("u5", "/clear", 5),
    user("u6", "this message is intentionally very long ".repeat(20), 6),
  ];
  let profile = emptyReplyStyleProfile();
  profile = learnReplyStyleFromBlocks(profile, "t", blocks, 100);
  assert.equal(profile.samples, 2);
  assert.equal(profile.updatedAt, 100);
  const same = learnReplyStyleFromBlocks(profile, "t", blocks, 200);
  assert.equal(same, profile, "the same block ids are not learned twice");

  const stored = JSON.parse(JSON.stringify(profile));
  assert.ok(!JSON.stringify(stored).includes("login"));
  assert.ok(!JSON.stringify(stored).includes("update the tests"));
  assert.deepEqual(parseReplyStyleProfile(stored), profile);

  const dirty = {
    samples: -5,
    language: { en: 1e12, id: "many" },
    casing: { lower: -1, sentence: 3, upper: 0 },
    terminalDot: 2,
    terminalBare: "x",
    words: 10,
    short: 1,
    emoji: 0,
    phrases: { "p@ssw0rd": 99, yes: 9, "sounds good": 999999 },
    recent: ["a", 7, "", "x".repeat(200)],
    updatedAt: 123,
  };
  const clean = parseReplyStyleProfile(dirty);
  assert.equal(clean.samples, 0);
  assert.equal(clean.language.en, 1_000_000);
  assert.equal(clean.language.id, 0);
  assert.equal(clean.casing.sentence, 3);
  assert.deepEqual(clean.phrases, { "sounds good": 100_000, yes: 9 });
  assert.deepEqual(clean.recent, ["a"]);
  assert.equal(parseReplyStyleProfile("broken").samples, 0);

  let many = emptyReplyStyleProfile();
  for (let i = 0; i < MAX_PROFILE_RECENT + 10; i++) {
    many = learnReplyStyleSample(many, `ok ${i}`, `key-${i}`, i);
  }
  assert.equal(many.recent.length, MAX_PROFILE_RECENT);
  assert.deepEqual(emptyReplyStyleProfile().phrases, {});
});

test("suggestions stay short, distinct and within the requested 2-4 count", () => {
  for (const max of [2, 3, 4, 20]) {
    const result = deriveReplySuggestions(
      input([assistant("a1", "Updated the parser and all tests passed.")]),
      { max },
    );
    const values = texts(result);
    assert.ok(values.length >= 2 && values.length <= MAX_REPLY_SUGGESTIONS);
    assert.ok(values.length <= Math.min(4, max === 20 ? 4 : max));
    assert.equal(new Set(values.map((v) => v.toLowerCase())).size, values.length);
    for (const value of values) {
      assert.ok(value.length > 0 && value.length <= MAX_SUGGESTION_CHARS);
      assert.ok(!value.includes("\n"));
    }
  }
});

test("stale, streaming, already-answered and archived states suppress suggestions", () => {
  const blocks = [
    user("u1", "Fix login", 1),
    assistant("a1", "Should I proceed to update the docs?", {}, 2),
    turnEnd("e1", 3),
  ];
  const set = deriveReplySuggestions(input(blocks, { lastSeq: 10 }));
  assert.ok(set && set.suggestions.length >= 2);

  assert.equal(isSuggestionStale(set, { threadId: "thread-1", status: "idle", lastSeq: 10 }), false);
  assert.equal(isSuggestionStale(set, { threadId: "thread-1", status: "idle", lastSeq: 11 }), true);
  assert.equal(isSuggestionStale(set, { threadId: "other", status: "idle", lastSeq: 10 }), true);
  assert.equal(isSuggestionStale(set, { threadId: "thread-1", status: "running", lastSeq: 10 }), true);
  assert.deepEqual(liveReplySuggestions(set, { threadId: "thread-1", status: "idle", lastSeq: 11 }), []);
  assert.equal(liveReplySuggestions(set, { threadId: "thread-1", status: "idle", lastSeq: 10 }).length, 3);

  assert.equal(deriveReplySuggestions(input(blocks, { status: "running" })), null);
  assert.equal(deriveReplySuggestions(input(blocks, { status: "awaiting-approval" })), null);
  assert.equal(deriveReplySuggestions(input(blocks, { status: "archived" })), null);
  assert.equal(deriveReplySuggestions(input([user("u1", "Fix login"), assistant("a1", "Working...", { complete: false })])), null);
  assert.equal(
    deriveReplySuggestions(
      input([
        assistant("a1", "Should I proceed?"),
        user("u2", "Actually do this instead", 4),
      ]),
    ),
    null,
  );
  assert.equal(deriveReplySuggestions(input([])), null);
  assert.equal(deriveReplySuggestions(input([assistant("a1", "   ")])), null);
});

test("secret and permission prompts are suppressed or filtered out", () => {
  assert.equal(
    deriveReplySuggestions(input([assistant("a1", "Please enter your API key.")])),
    null,
  );
  assert.equal(
    deriveReplySuggestions(input([assistant("a1", "Should I grant the app permission to read files?")])),
    null,
  );
  assert.ok(
    deriveReplySuggestions(input([assistant("a1", "Should I reduce the token count in the prompt?")])),
    "ordinary coding questions about tokens stay eligible",
  );
  const filtered = deriveReplySuggestions(
    input([
      assistant("a1", "Which should I do?\n1. Fix the token flow\n2. Add retry logic"),
    ]),
  );
  for (const value of texts(filtered)) {
    assert.doesNotMatch(value, /token|permission|password|api key|secret/i);
  }
});

test("feed previews without blocks still yield suggestions and stay fresh by anchor", () => {
  const set = deriveReplySuggestions({
    threadId: "feed-1",
    title: "Docs",
    status: "idle",
    lastSeq: 7,
    reply: "Should I update the README?",
  });
  assert.ok(set && set.suggestions.length === 3);
  assert.equal(isSuggestionStale(set, { threadId: "feed-1", status: "idle", lastSeq: 7 }), false);
  assert.equal(isSuggestionStale(set, { threadId: "feed-1", status: "idle", lastSeq: 8 }), true);
  assert.equal(
    isSuggestionStale(set, {
      threadId: "feed-1",
      status: "idle",
      lastSeq: 7,
      reply: "Should I update the README?",
    }),
    false,
  );
  assert.equal(
    isSuggestionStale(set, {
      threadId: "feed-1",
      status: "idle",
      lastSeq: 7,
      reply: "Should I update the changelog?",
    }),
    true,
  );
  assert.deepEqual(replySuggestionsFor(null), []);
});

test("connected suggestions stay on the chosen machine and account after a restart", () => {
  for (const provider of ["omp", "pi", "claude-code", "codex", "antigravity"]) {
    const choice = { provider, id: "vendor/model", instance: "work", machine: "laptop" };
    const saved = parseReplyModel(JSON.parse(JSON.stringify(choice)));
    assert.deepEqual(connectedReplyTarget(saved, "laptop"), choice);
    assert.equal(connectedReplyTarget(saved, "desktop"), undefined);
    assert.equal(connectedReplyTarget(saved, undefined), undefined);
    assert.equal(connectedReplyTarget(parseReplyModel({ ...choice, instance: "" }), "laptop"), undefined);
    assert.equal(connectedReplyTarget(parseReplyModel({ ...choice, provider: "openrouter" }), "laptop"), undefined);
  }
});

test("model preferences retain the provider and fall back to local for old or damaged settings", () => {
  for (const value of [undefined, null, "on-device", "unknown", {}, { provider: "codex", id: " " }]) {
    assert.equal(parseReplyModel(value), "on-device");
  }
  const choice = { provider: "omp", id: "backend/model" };
  assert.deepEqual(parseReplyModel(JSON.parse(JSON.stringify(choice))), choice);
});

test("local Indonesian choices drop the question frame, completed tests do not ask to rerun", () => {
  const local = reply => replySuggestionsFor({ reply, status: "idle" }, { max: 4 }).map(s => s.text);
  assert.deepEqual(local("Mau Android atau iOS dulu?"), ["Pakai Android", "Pakai iOS", "Dua-duanya oke"]);
  assert.deepEqual(local("All tests passed.").slice(0, 2), ["Show me the diff", "What changed?"]);
});

test("the separate suggestion picker always opens on providers with Local available offline", () => {
  const source = file => readFileSync(new URL("../src/features/settings/" + file, import.meta.url), "utf8");
  const settings = source("ReplySettings.tsx");
  const sheet = source("ReplyModelSheet.tsx");
  assert.doesNotMatch(settings + sheet, /ModelPickerSheet|ModelPickerPanel|setDraft/);
  assert.doesNotMatch(settings.match(/<ListRow title="Model"[\s\S]*?\/>/)[0], /disabled=/);
  assert.match(sheet, /useState<Source>\(\)/);
  assert.match(sheet, /title="Local"[\s\S]*?select\("on-device"\)[\s\S]*?machine && rows.length/);
  assert.match(sheet, /onBack=\{source \? back : onClose\}/);
});

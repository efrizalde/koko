import assert from "node:assert/strict";
import { test } from "node:test";
import type { PalGroup, PalGroupMessage } from "./types.ts";
import {
  canContinue,
  groupDraftProblems,
  groupPreview,
  insertMention,
  keepsEveryone,
  keptMentions,
  mayBeSilence,
  mentionMatches,
  mentionQuery,
  mergeMessages,
  noticeLine,
} from "./palGroups.ts";

const mira = { palId: "p1", name: "Mira" };
const nova = { palId: "p2", name: "Nova" };
const amira = { palId: "p3", name: "Amira" };

const message = (seq: number, patch: Partial<PalGroupMessage> = {}): PalGroupMessage => ({
  id: `m${seq}`,
  group_id: "g",
  seq,
  author: { kind: "user" },
  text: `m${seq}`,
  created_at: "2026-12-19T00:00:00Z",
  ...patch,
});

const group = (patch: Partial<PalGroup> = {}): PalGroup => ({
  id: "g",
  name: "Team",
  members: [{ pal_id: "p1" }, { pal_id: "p2" }],
  created_at: "2026-12-19T00:00:00Z",
  updated_at: "2026-12-19T00:00:00Z",
  ...patch,
});

test("a mention starts at an @ that is not inside a word", () => {
  assert.deepEqual(mentionQuery("hi @Mi"), { start: 3, query: "Mi" });
  assert.deepEqual(mentionQuery("@"), { start: 0, query: "" });
  assert.equal(mentionQuery("mail me@home"), null);
  assert.equal(mentionQuery("no mention"), null);
  assert.equal(mentionQuery("@Mira\nnext"), null);
});

test("matches put names that start with the query first, then the ones that contain it", () => {
  const found = mentionMatches([amira, mira, nova], "mi");
  assert.deepEqual(found.members.map((c) => c.name), ["Mira", "Amira"]);
  assert.equal(found.everyone, false);
  assert.equal(mentionMatches([mira, nova], "").everyone, true);
  assert.equal(mentionMatches([mira], "").everyone, false, "one Pal needs no everyone");
});

test("a picked name replaces the query, and only picks still in the text are sent", () => {
  assert.equal(insertMention("hey @Mi", 4, "Mira"), "hey @Mira ");
  assert.deepEqual(keptMentions("@Nova and @mira, look", [mira, nova]), ["p2", "p1"]);
  assert.deepEqual(keptMentions("never mind", [mira]), []);
  assert.equal(keepsEveryone("@everyone hi"), true);
  assert.equal(keepsEveryone("a@everyone.com"), false);
  assert.equal(keepsEveryone("@everyones"), false);
});

test("notices, continue and silence", () => {
  assert.match(noticeLine("member_unavailable", ""), /inactive or paused/);
  assert.match(noticeLine("member_failed", "quota"), /: quota$/);
  assert.equal(noticeLine("plan_failed", ""), "Couldn't make a plan.");
  assert.equal(noticeLine("plan_stopped", ""), "The plan was stopped.");
  assert.equal(canContinue(group(), [message(1), message(2, { kind: "round_end", author: { kind: "system" } })]), true);
  assert.equal(canContinue(group({ round: { id: "r", responders: [], speaking: [], posted: 0, started_at: "" } }), [message(1, { kind: "round_end" })]), false);
  assert.equal(canContinue(group(), [message(1)]), false);
  assert.equal(mayBeSilence("NO_R"), true);
  assert.equal(mayBeSilence("No, really"), false);
});

test("pages merge by seq and the create form names what is missing", () => {
  assert.deepEqual(mergeMessages([message(2), message(3)], [message(1), message(3, { text: "new" })]).map((m) => [m.seq, m.text]), [[1, "m1"], [2, "m2"], [3, "new"]]);
  assert.deepEqual(groupDraftProblems({ name: " ", palIds: [] }), { name: "Add a name", members: "Pick at least one Pal" });
  assert.deepEqual(groupDraftProblems({ name: "Team", palIds: ["a"] }), {});
  assert.ok(groupDraftProblems({ name: "Team", palIds: ["1", "2", "3", "4", "5", "6", "7"] }).members);
});

test("the list preview", () => {
  const nameOf = (id: string) => (id === "p1" ? "Mira" : "Nova");
  assert.equal(groupPreview(group(), nameOf), "2 Pals");
  assert.equal(groupPreview(group({ last_message: message(1, { text: "hi  there" }) }), nameOf), "You: hi there");
  assert.equal(groupPreview(group({ last_message: message(1, { author: { kind: "pal", pal_id: "p1" }, text: "yo" }) }), nameOf), "Mira: yo");
  assert.equal(groupPreview(group({ last_message: message(1, { kind: "plan", author: { kind: "pal", pal_id: "p1" } }) }), nameOf), "Mira proposed a plan");
  assert.equal(groupPreview(group({ last_message: message(1, { kind: "plan_end", author: { kind: "system" } }) }), nameOf), "Plan finished");
  const files = [{ asset_id: "a", name: "a.png", media_type: "image/png" }];
  assert.equal(groupPreview(group({ last_message: message(1, { text: "", attachments: files }) }), nameOf), "You: 1 file");
});

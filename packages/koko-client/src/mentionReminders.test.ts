import { expect, test } from "bun:test";
import {
  addMentionReminder,
  dismissGroupMentions,
  mentionCountsByGroup,
  mentionPreview,
  newestMentionAtByGroup,
  mentionReminderFromEvent,
  MENTION_REMINDERS_PER_GROUP,
  orderedMentionReminders,
  parseMentionReminders,
  settleMentionReminder,
  type MentionReminder,
} from "./mentionReminders.ts";
import type { ThreadEvent } from "./types.ts";

const reminder = (group: string, n: number): MentionReminder => ({
  id: `${group}:m${n}`,
  group_id: group,
  message_id: `m${n}`,
  turn_id: `t${n}`,
  seq: n,
  role: "assistant",
  preview: `@you look at ${n}`,
  at: `2026-12-14T0${n}:00:00.000Z`,
});

test("a personal mention is found in prose, not in code or an address", () => {
  expect(mentionPreview("done\n@you the api repo needs a call")).toBe("@you the api repo needs a call");
  expect(mentionPreview("ping @You when ready")).toBe("ping @You when ready");
  expect(mentionPreview("run `@you` to test")).toBeNull();
  expect(mentionPreview("run ``@you`` to test")).toBeNull();
  expect(mentionPreview("run ``code ` @you`` to test")).toBeNull();
  expect(mentionPreview("```\n@you\n```")).toBeNull();
  expect(mentionPreview("~~~\n@you\n~~~")).toBeNull();
  expect(mentionPreview("````\n```\n@you\n````")).toBeNull();
  expect(mentionPreview("~~~\n@you\n~~~\n@you the api repo needs a call")).toBe("@you the api repo needs a call");
  expect(mentionPreview("mail@you.example replied")).toBeNull();
  expect(mentionPreview("@your call")).toBeNull();
  expect(mentionPreview("nothing here")).toBeNull();
});

test("only group threads raise reminders, from replies, inbound messages and results", () => {
  const group = { members: [{ path: "api" }, { path: "web" }] } as never;
  const reply = {
    kind: "assistant_message_completed", thread_id: "g1", turn_id: "t1", seq: 9,
    at: "2026-12-14T01:00:00.000Z", message_id: "m1", origin: { kind: "root" }, text: "@you decide", thinking: null,
  } as unknown as ThreadEvent;
  expect(mentionReminderFromEvent(reply, group)?.preview).toBe("@you decide");
  expect(mentionReminderFromEvent(reply, { members: [] })).toBeNull();
  expect(mentionReminderFromEvent(reply, null)).toBeNull();

  const inbound = {
    kind: "turn_started", thread_id: "g1", turn_id: "t2", seq: 12, at: "2026-12-14T02:00:00.000Z", message_id: "m2",
    message: { parts: [{ type: "thread_message", message_id: "x", from_title: "api", purpose: "question", body: "@you which branch?" }] },
  } as unknown as ThreadEvent;
  expect(mentionReminderFromEvent(inbound, group)).toMatchObject({ message_id: "m2", role: "user" });

  const result = {
    kind: "turn_started", thread_id: "g1", turn_id: "t3", seq: 15, at: "2026-12-14T03:00:00.000Z", message_id: "m3",
    message: { parts: [{ type: "agent_results", items: [{ result: "shipped; @you verify the deploy" }] }] },
  } as unknown as ThreadEvent;
  // The jump lands on the turn holding the returned result.
  expect(mentionReminderFromEvent(result, group)).toMatchObject({ message_id: "m3", turn_id: "t3" });

  const own = {
    kind: "turn_started", thread_id: "g1", turn_id: "t4", seq: 18, at: "2026-12-14T04:00:00.000Z", message_id: "m4",
    message: { parts: [{ type: "text", text: "@you note to self" }] },
  } as unknown as ThreadEvent;
  expect(mentionReminderFromEvent(own, group)).toBeNull();
});

test("reminders coalesce per message and cap per group without touching other groups", () => {
  let list: MentionReminder[] = [];
  for (let n = 1; n <= MENTION_REMINDERS_PER_GROUP + 2; n++) list = addMentionReminder(list, reminder("g1", n));
  list = addMentionReminder(list, reminder("g2", 1));
  expect(list.filter((r) => r.group_id === "g1")).toHaveLength(MENTION_REMINDERS_PER_GROUP);
  expect(list[0]?.id).toBe("g1:m3");
  expect(mentionCountsByGroup(list)).toEqual({ g1: MENTION_REMINDERS_PER_GROUP, g2: 1 });
  const again = addMentionReminder(list, reminder("g2", 1));
  expect(again).toBe(list);
});

test("settling is exactly once and dismissal does not leak across groups", () => {
  const list = [reminder("g1", 1), reminder("g1", 2), reminder("g2", 1)];
  const settled = settleMentionReminder(list, "g1:m1");
  expect(settled.map((r) => r.id)).toEqual(["g1:m2", "g2:m1"]);
  expect(settleMentionReminder(settled, "g1:m1")).toBe(settled);
  expect(dismissGroupMentions(settled, "g1").map((r) => r.id)).toEqual(["g2:m1"]);
  expect(dismissGroupMentions(settled, "nope")).toBe(settled);
});

test("the list orders newest first and persisted junk is dropped", () => {
  const list = [reminder("g1", 1), reminder("g2", 3), reminder("g1", 2)];
  expect(orderedMentionReminders(list).map((r) => r.id)).toEqual(["g2:m3", "g1:m2", "g1:m1"]);
  expect(parseMentionReminders([reminder("g1", 1), { id: 3 }, null, "x"])).toEqual([reminder("g1", 1)]);
  expect(parseMentionReminders("nope")).toEqual([]);
});

test("the newest mention per group keys the list rules", () => {
  const list = [reminder("g1", 1), reminder("g1", 3), reminder("g2", 2)];
  expect(newestMentionAtByGroup(list)).toEqual({ g1: "2026-12-14T03:00:00.000Z", g2: "2026-12-14T02:00:00.000Z" });
  expect(newestMentionAtByGroup([])).toEqual({});
});

test("a long mention preview cuts on a grapheme boundary", () => {
  const atBoundary = mentionPreview(`@you ${"a".repeat(133)}😀 tail`);
  expect(atBoundary).toBe(`@you ${"a".repeat(133)}😀…`);
  expect(atBoundary?.isWellFormed()).toBe(true);
  // 105 graphemes fits the cap even though it is 205 UTF-16 units.
  expect(mentionPreview(`@you ${"😀".repeat(100)}`)).toBe(`@you ${"😀".repeat(100)}`);
});

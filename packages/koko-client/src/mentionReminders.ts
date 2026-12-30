// Personal mention reminders (#443): an `@you` in a group thread (a thread
// spanning several repositories, where several agents report into one place)
// creates a reminder of its own, independent of the thread's unread mark.
// Marking the thread read, or dismissing every notification, never settles a
// mention; only viewing the original message (jumping to it) or dismissing
// that reminder does, and each reminder settles exactly once. Dismissal is
// per group thread: clearing one group's mentions leaves the others alone.
// Reminders are capped and coalesced per group so a busy thread cannot flood
// the list. Pure rules shared by desktop and mobile; each client persists
// the list with its own list preferences.

import { clipGraphemesWithin } from "./text.ts";
import type { MessageId, Thread, ThreadEvent, ThreadId, TurnId } from "./types.ts";

/** The token that mentions the reader personally. */
export const PERSONAL_MENTION = "@you";

/** Most reminders one group thread may hold; older ones coalesce away. */
export const MENTION_REMINDERS_PER_GROUP = 5;

/** Most reminders kept across every group thread. */
export const MENTION_REMINDERS_TOTAL = 50;

export interface MentionReminder {
  /** `${group_id}:${message_id}`: one reminder per mentioning message. */
  id: string;
  /** The group thread the mention landed in. */
  group_id: ThreadId;
  /** The message that mentions the reader (the jump target). */
  message_id: MessageId;
  /** The turn holding that message, for the jump's row lookup. */
  turn_id: TurnId;
  /** Event sequence of the mentioning message in its thread. */
  seq: number;
  /** Whether the mentioning message is an assistant reply or an inbound row. */
  role: "assistant" | "user";
  /** The mentioning line, collapsed and bounded, for the reminder list. */
  preview: string;
  /** When the mention landed (RFC 3339). */
  at: string;
}

/**
 * The mentioning line of `text`, or null when it never mentions the reader.
 * Mentions inside fenced or inline code are examples, not mentions, and an
 * address like `mail@you.example` is not one either.
 */
export function mentionPreview(text: string): string | null {
  // Fences open with three or more backticks or tildes and close with at
  // least as many of the same marker alone on a line; an unclosed fence
  // runs to the end. Inline spans close with the run that opened them, so
  // a double-backtick span may hold single backticks.
  const kept: string[] = [];
  let fence: { marker: string; length: number } | null = null;
  for (const line of text.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (match && match[1]![0] === fence.marker && match[1]!.length >= fence.length && !match[2]!.trim()) fence = null;
      continue;
    }
    if (match && !(match[1]![0] === "`" && match[2]!.includes("`"))) {
      fence = { marker: match[1]![0]!, length: match[1]!.length };
      continue;
    }
    kept.push(line);
  }
  const prose = kept.join("\n").replace(/(`+)((?:(?!\1)[^\n])+?)\1(?!`)/g, " ");
  for (const line of prose.split("\n")) {
    if (!/(?:^|[^\w@])@you(?![\w-])/i.test(line)) continue;
    const collapsed = line.replace(/[#>*_[\]]/g, "").replace(/\s+/g, " ").trim();
    if (collapsed) return clipGraphemesWithin(collapsed, 140);
  }
  return null;
}

/**
 * The reminder one event creates, or null. Only group threads (they carry a
 * member snapshot) raise reminders, and only for words aimed at the reader:
 * an assistant reply, a message another thread sent in, or a delegated
 * agent's returned result. The reader's own typed text never reminds them.
 * A result mention jumps to the turn holding the result, not to the message
 * that asked for it.
 */
export function mentionReminderFromEvent(event: ThreadEvent, thread: Pick<Thread, "members"> | null | undefined): MentionReminder | null {
  if (!thread?.members?.length || !event.turn_id) return null;
  const base = { group_id: event.thread_id, turn_id: event.turn_id, seq: event.seq, at: event.at };
  if (event.kind === "assistant_message_completed") {
    const preview = mentionPreview(event.text);
    return preview ? { ...base, id: `${event.thread_id}:${event.message_id}`, message_id: event.message_id, role: "assistant", preview } : null;
  }
  if (event.kind === "turn_started") {
    for (const part of event.message.parts) {
      const text =
        part.type === "thread_message" ? part.body
        : part.type === "agent_results" ? part.items.map((item) => item.result ?? item.error ?? "").join("\n")
        : null;
      if (text === null) continue;
      const preview = mentionPreview(text);
      if (preview) return { ...base, id: `${event.thread_id}:${event.message_id}`, message_id: event.message_id, role: "user", preview };
    }
  }
  return null;
}

/**
 * Add a reminder, coalescing a repeat of the same message and capping each
 * group (oldest first out) and the whole list. Returns the same array when
 * the reminder is already recorded unchanged.
 */
export function addMentionReminder(reminders: readonly MentionReminder[], reminder: MentionReminder): MentionReminder[] {
  const existing = reminders.find((r) => r.id === reminder.id);
  if (existing && existing.preview === reminder.preview && existing.seq === reminder.seq) return reminders as MentionReminder[];
  let next = [...reminders.filter((r) => r.id !== reminder.id), reminder];
  const inGroup = next.filter((r) => r.group_id === reminder.group_id);
  if (inGroup.length > MENTION_REMINDERS_PER_GROUP) {
    const drop = new Set(inGroup.slice(0, inGroup.length - MENTION_REMINDERS_PER_GROUP).map((r) => r.id));
    next = next.filter((r) => !drop.has(r.id));
  }
  if (next.length > MENTION_REMINDERS_TOTAL) next = next.slice(next.length - MENTION_REMINDERS_TOTAL);
  return next;
}

/** Settle one reminder (viewed or dismissed). Exactly once: an absent id is a no-op returning the same array. */
export function settleMentionReminder(reminders: readonly MentionReminder[], id: string): MentionReminder[] {
  return reminders.some((r) => r.id === id) ? reminders.filter((r) => r.id !== id) : (reminders as MentionReminder[]);
}

/** Dismiss every reminder of one group thread; other groups keep theirs. Same array when the group had none. */
export function dismissGroupMentions(reminders: readonly MentionReminder[], groupId: string): MentionReminder[] {
  return reminders.some((r) => r.group_id === groupId) ? reminders.filter((r) => r.group_id !== groupId) : (reminders as MentionReminder[]);
}

/** The reminder list order: newest mention first. Every listed reminder is unsettled, so mentions lead any list they join. */
export function orderedMentionReminders(reminders: readonly MentionReminder[]): MentionReminder[] {
  return [...reminders].sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq);
}

/** How many unsettled mentions each group thread holds. */
export function mentionCountsByGroup(reminders: readonly MentionReminder[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of reminders) counts[r.group_id] = (counts[r.group_id] ?? 0) + 1;
  return counts;
}

/**
 * When each group thread's newest unsettled mention landed (RFC 3339), keyed by
 * group id. Thread lists read this to keep a mentioned group out of every fold
 * (settled, snoozed, older) and to lead with the newest mention first: a
 * personal mention persists until it is seen or dismissed, never auto-hidden.
 */
export function newestMentionAtByGroup(reminders: readonly MentionReminder[]): Record<string, string> {
  const newest: Record<string, string> = {};
  for (const r of reminders) if (!newest[r.group_id] || r.at.localeCompare(newest[r.group_id]!) > 0) newest[r.group_id] = r.at;
  return newest;
}

/** Validate a persisted reminder list; anything malformed is dropped, never fatal. */
export function parseMentionReminders(value: unknown): MentionReminder[] {
  if (!Array.isArray(value)) return [];
  const out: MentionReminder[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.id === "string" && typeof r.group_id === "string" && typeof r.message_id === "string" &&
      typeof r.turn_id === "string" && typeof r.seq === "number" && typeof r.preview === "string" &&
      typeof r.at === "string" && (r.role === "assistant" || r.role === "user")
    ) {
      out.push(r as unknown as MentionReminder);
    }
  }
  return out.slice(-MENTION_REMINDERS_TOTAL);
}

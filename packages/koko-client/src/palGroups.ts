// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Pal group chats (#248) as clients show them: the composer's @-mention picker (which members match what is typed after
// an `@`, inserting a picked name, and keeping only the picks still written in the text when sending), the words for a
// notice, whether a round can be continued, the create form's checks, and merging timeline pages. Pure: no store, no
// transport.

import {
  PAL_GROUP_MAX_MEMBERS,
  PAL_GROUP_MIN_MEMBERS,
  PAL_GROUP_NAME_MAX_CHARS,
  PAL_GROUP_NO_REPLY,
  type PalGroup,
  type PalGroupMessage,
  type PalGroupNotice,
  type PalId,
} from "./types.ts";

/** A member the composer can mention. */
export interface MentionCandidate {
  palId: PalId;
  name: string;
}

/** The label that addresses everyone, offered first in the picker. */
export const EVERYONE_LABEL = "everyone";

/** The `@query` being typed at the end of the text, or null when the text does not end in one. An `@` inside a word
 *  (an email address) does not start a mention. */
export function mentionQuery(text: string): { start: number; query: string } | null {
  const at = text.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && /[A-Za-z0-9._%+-]/.test(text[at - 1] ?? "")) return null;
  const query = text.slice(at + 1);
  // A name can hold spaces, but a line break or a second space ends the mention.
  if (/\n|\s\s/.test(query) || query.length > 40) return null;
  return { start: at, query };
}

/** Members whose name starts with (then contains) the query, case-insensitively; "everyone" first when it matches. */
export function mentionMatches(candidates: readonly MentionCandidate[], query: string): { everyone: boolean; members: MentionCandidate[] } {
  const q = query.trim().toLocaleLowerCase();
  const starts = candidates.filter((c) => c.name.toLocaleLowerCase().startsWith(q));
  const contains = candidates.filter((c) => !starts.includes(c) && c.name.toLocaleLowerCase().includes(q));
  return { everyone: candidates.length > 1 && EVERYONE_LABEL.startsWith(q), members: [...starts, ...contains] };
}

/** Replace the `@query` at `start` with `@label ` (the text after the mention is kept). */
export function insertMention(text: string, start: number, label: string): string {
  return `${text.slice(0, start)}@${label} `;
}

/** The structured mentions to send: picks whose `@name` is still in the text, in the order they appear there. */
export function keptMentions(text: string, picked: readonly MentionCandidate[]): PalId[] {
  const lower = text.toLocaleLowerCase();
  const found = picked
    .map((c) => ({ palId: c.palId, at: lower.indexOf(`@${c.name.toLocaleLowerCase()}`) }))
    .filter((entry) => entry.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((entry) => entry.palId);
  return [...new Set(found)];
}

/** Whether `@everyone` is still written in the text. */
export function keepsEveryone(text: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9._%+-])@${EVERYONE_LABEL}(?![A-Za-z0-9_])`, "i").test(text);
}

/** The line a notice shows under the Pal's name. */
export function noticeLine(notice: PalGroupNotice | null | undefined, detail: string | undefined): string {
  switch (notice) {
    case "member_unavailable":
      return "Can't answer right now. It is inactive or paused.";
    case "member_timeout":
      return "Ran out of time and sat out the rest of the round.";
    case "member_failed":
      return detail?.trim() ? `Couldn't answer and sat out the rest of the round: ${detail.trim()}` : "Couldn't answer and sat out the rest of the round.";
    case "plan_failed":
      return detail?.trim() ? `Couldn't make a plan: ${detail.trim()}` : "Couldn't make a plan.";
    case "plan_stopped":
      return "The plan was stopped.";
    default:
      return detail?.trim() ?? "";
  }
}

/** Upstream `canContinue`: no round running and the newest message is a round end. */
export function canContinue(group: PalGroup | null | undefined, messages: readonly PalGroupMessage[]): boolean {
  if (!group || group.round) return false;
  const last = messages.length ? messages[messages.length - 1] : group.last_message;
  return last?.kind === "round_end";
}

/** Whether streamed text could still become the silence word, so it should not flash on screen. */
export function mayBeSilence(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === "" || PAL_GROUP_NO_REPLY.startsWith(trimmed);
}

/** Merge a page into what the client holds, by `seq`, oldest first. */
export function mergeMessages(held: readonly PalGroupMessage[], page: readonly PalGroupMessage[]): PalGroupMessage[] {
  const bySeq = new Map<number, PalGroupMessage>();
  for (const message of held) bySeq.set(message.seq, message);
  for (const message of page) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** What keeps a new group from being created, by field. */
export function groupDraftProblems(draft: { name: string; palIds: readonly PalId[] }): Partial<Record<"name" | "members", string>> {
  const problems: Partial<Record<"name" | "members", string>> = {};
  const name = draft.name.trim();
  if (!name) problems.name = "Add a name";
  else if ([...name].length > PAL_GROUP_NAME_MAX_CHARS) problems.name = `Keep it under ${PAL_GROUP_NAME_MAX_CHARS} characters`;
  if (draft.palIds.length < PAL_GROUP_MIN_MEMBERS) problems.members = "Pick at least one Pal";
  else if (draft.palIds.length > PAL_GROUP_MAX_MEMBERS) problems.members = `Pick up to ${PAL_GROUP_MAX_MEMBERS} Pals`;
  return problems;
}

/** A group's line in a list: the newest message, short. */
export function groupPreview(group: PalGroup, nameOf: (palId: PalId) => string): string {
  const last = group.last_message;
  if (!last) return `${group.members.length} ${group.members.length === 1 ? "Pal" : "Pals"}`;
  if (last.kind === "round_end") return "Round ended";
  if (last.kind === "plan_end") return "Plan finished";
  if (last.kind === "plan" && last.author.kind === "pal") return `${nameOf(last.author.pal_id)} proposed a plan`;
  const text = (last.text ?? "").replace(/\s+/g, " ").trim();
  if (last.author.kind === "user") return `You: ${text || `${last.attachments?.length ?? 0} ${last.attachments?.length === 1 ? "file" : "files"}`}`;
  if (last.author.kind === "pal") {
    if (last.kind !== "notice") return `${nameOf(last.author.pal_id)}: ${text}`;
    if (last.notice === "plan_failed") return `${nameOf(last.author.pal_id)} couldn't make a plan`;
    if (last.notice === "plan_stopped") return "Plan stopped";
    return `${nameOf(last.author.pal_id)} couldn't answer`;
  }
  return text;
}

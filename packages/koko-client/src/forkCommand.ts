// The `/fork` composer command: fork from the last completed agent reply.
// Eligibility mirrors the reply's own fork action (a settled answer that is
// still in the conversation, never a helper thread), with one stricter rule:
// only the last turn counts. When it cannot be forked the caller shows the
// reason and keeps the draft; it never falls back to an older reply.
import { groupTurns, type Block } from "./transcript.ts";
import type { TurnId } from "./types.ts";

export type LastReplyFork = { turnId: TurnId } | { reason: string };

export function lastReplyFork(
  blocks: readonly Block[],
  options: { subagent?: boolean } = {},
): LastReplyFork {
  if (options.subagent)
    return { reason: "Helper threads can't be forked. Open the main thread to fork from its last reply." };
  const groups = groupTurns([...blocks]);
  // Markers and notices after a reply belong to that reply's turn; a turn
  // only counts once it has a prompt, an answer, an end, or work running.
  const turns = groups.filter((g) => g.user || g.answer || g.end || g.running);
  const last = turns[turns.length - 1];
  if (!last) return { reason: "There is no reply to fork from yet." };
  // A late report is a second segment of the same turn; the fork boundary is
  // the turn, so its segments stand or fall together.
  const segments = groups.filter((g) => g.turnId === last.turnId);
  if (segments.some((g) => g.running) || !segments.some((g) => g.end))
    return { reason: "The last reply is still being written. Fork when it finishes." };
  if (segments.some((g) => g.end?.error))
    return { reason: "The last reply failed, so there is no finished reply to fork from." };
  if (segments.some((g) => g.rewound || g.discarded))
    return { reason: "The last reply was rewound out of the conversation, so it can't be forked from." };
  if (!segments.some((g) => g.answer))
    return { reason: "The last reply has no finished answer to fork from." };
  return { turnId: last.turnId };
}

/**
 * Why a menu fork must refuse while the draft holds attachments or quotes:
 * the fork opens a new thread without them, so they would be stranded in
 * this draft with no sign they were left out. Null means the draft is clean
 * and the fork may open its environment choice.
 */
export function forkDraftRefusal(draft: { attachments: number; quotes: number }): string | null {
  if (draft.attachments > 0 && draft.quotes > 0)
    return "Send or remove the attachments and quotes in this draft before forking.";
  if (draft.attachments > 0)
    return "Send or remove the attachments in this draft before forking.";
  if (draft.quotes > 0)
    return "Send or remove the quotes in this draft before forking.";
  return null;
}

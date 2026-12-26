import { versionAtLeast } from "./newChat.ts";
import { problemOf } from "./problem.ts";
import { STEER_TURN_ENDED_SUBJECT } from "./problems.ts";
import type { ThreadStatus, TurnId } from "./types.ts";

/** Agents whose running turn accepts steering (`threads.steer`). The others only queue a follow-up. */
export const STEERABLE: readonly string[] = ["claude-code", "codex", "cursor", "pi", "omp", "antigravity", "grok-build", "muse"];

/** Whether a running turn of this agent takes a steer now: pass the kind, or anything carrying one (a `Thread.provider`). */
export function canSteer(provider: string | { kind: string } | null | undefined): boolean {
  const kind = typeof provider === "string" ? provider : provider?.kind;
  return !!kind && STEERABLE.includes(kind);
}

/** Cursor and Grok confirm a steer later, so the daemon leaves their Pal messages queued. */
const CONFIRMS_LATER: readonly string[] = ["cursor", "grok-build"];

/** Why a message queued in a Pal chat is waiting, or `null` when nothing needs saying: it is
 * about to join the running turn (`pals.queue.join.v1`), or no turn is running. `version` is the
 * installed agent's: Antigravity takes input mid turn from 1.5. */
export function palQueueNote(name: string, thread: { status: ThreadStatus; provider: { kind: string } }, version?: string | null): string | null {
  const who = name || "your Pal";
  if (thread.status === "awaiting-approval") return `Answer above and ${who} reads this`;
  if (thread.status !== "running") return null;
  const tooOld = thread.provider.kind === "antigravity" && !!version && !versionAtLeast(version, "1.5.0");
  const joins = canSteer(thread.provider) && !CONFIRMS_LATER.includes(thread.provider.kind) && !tooOld;
  return joins ? null : `${who} reads this next`;
}

/** The turn a steer from this screen means to join, read from the transcript tail the
 * client already holds: the latest turn with no end block, while the thread is running.
 * Naming it (`expected_turn_id`) lets the daemon refuse the steer if that turn ended
 * while the message was in flight, instead of delivering it ahead of queued follow-ups.
 * `undefined` when no running turn can be named; the steer then behaves as it always has.
 * No thread read is needed: the loaded tail is enough. */
export function runningTurnId(
  blocks: readonly { kind: string; turnId: TurnId }[],
  status: ThreadStatus | null | undefined,
): TurnId | undefined {
  if (status !== "running" && status !== "awaiting-approval") return undefined;
  const ended = new Set<TurnId>();
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]!;
    if (!block.turnId) continue;
    if (block.kind === "turn_end" || block.kind === "session_cleared") {
      ended.add(block.turnId);
      continue;
    }
    if (!ended.has(block.turnId)) return block.turnId;
  }
  return undefined;
}

/** Whether a steer was refused because the turn it named is no longer running: a
 * validation outcome, distinct from a transport failure. Nothing was recorded, so the
 * client queues the same message id behind its follow-ups, keeping its sent order. */
export function isSteerTurnEnded(error: unknown): boolean {
  const problem = problemOf(error);
  return problem?.kind === "conflict" && problem.subject === STEER_TURN_ENDED_SUBJECT;
}

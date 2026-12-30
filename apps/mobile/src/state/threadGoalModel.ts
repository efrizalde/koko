// The thread goal editor's draft rules (#114), shared by the sheet and its
// tests. The bound and the revision guard live in the daemon; this only
// keeps Save honest before the call.
import { MAX_THREAD_GOAL_CHARS, type ThreadGoal } from "../../../../packages/koko-client/src/types.ts";
import { count } from "./format.ts";

/** Characters the daemon counts: the trimmed text, by code point. */
export function goalChars(draft: string): number {
  return [...draft.trim()].length;
}

export interface GoalDraftState {
  chars: number;
  over: boolean;
  dirty: boolean;
  canSave: boolean;
}

export function goalDraftState(goal: ThreadGoal | null, draft: string): GoalDraftState {
  const chars = goalChars(draft);
  const over = chars > MAX_THREAD_GOAL_CHARS;
  const dirty = draft.trim() !== (goal?.text ?? "");
  return { chars, over, dirty, canSave: chars > 0 && !over && dirty };
}

/** The quiet line under the thread header: the goal itself, paused named first. */
export function goalBarText(goal: ThreadGoal): string {
  return goal.paused ? `Paused · ${goal.text}` : goal.text;
}

export function goalBarLabel(goal: ThreadGoal): string {
  return goal.paused ? `Paused goal: ${goal.text}. Edit goal` : `Goal: ${goal.text}. Edit goal`;
}

/** The rough per-turn cost line under the editor, singular at one token. */
export function goalTokenEstimateLabel(chars: number): string {
  return `About ${count(Math.ceil(chars / 4), "token")} each turn`;
}

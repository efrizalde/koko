// The durable problem state a daemon reports on a thread (`Thread.problem`),
// worded once so desktop and phone name the same failure the same way.
import type { Thread } from "./types.ts";

/** Short status word for lists, replacing the generic Failed or Archived. */
export const THREAD_PROBLEM_LABEL = "Damaged";

export const THREAD_PROBLEM_TITLE = "This thread cannot be read";

export const THREAD_PROBLEM_BODY =
  "A stored event is damaged, so Koko cannot open this conversation. Its data is untouched. Archive or delete it, or update Koko and restart.";

/** Whether the daemon marked this thread unreadable at startup recovery. */
export function threadHasProblem(thread: Pick<Thread, "problem"> | null | undefined): boolean {
  return thread?.problem === "stored_event_unreadable";
}

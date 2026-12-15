// The branch-resume notice (#199): a settled local thread records the branch
// its checkout was on when it last ran (`Thread.branch`). When the checkout
// has since switched branches, sending would silently resume the thread on
// the new branch, so the composer names both branches first. The notice is
// informational only: it never blocks sending, and the send itself records
// the current branch on the thread.
import type { Thread } from "./types.ts";

export interface BranchMismatch {
  /** The branch the thread last ran on. */
  threadBranch: string;
  /** The branch the checkout is on now; sending resumes the thread here. */
  currentBranch: string;
}

/** The slice of a thread the notice reads. */
export type BranchNoticeThread = Pick<Thread, "status" | "worktree" | "members" | "branch">;

/** Whether the thread could show the notice at all, before reading the checkout's branch. */
export function branchNoticeEligible(thread: BranchNoticeThread | null | undefined, remote = false): boolean {
  if (!thread || remote) return false;
  if (thread.status !== "idle" && thread.status !== "failed") return false;
  if (thread.worktree || (thread.members && thread.members.length > 0)) return false;
  return !!thread.branch?.trim();
}

/**
 * The mismatch to show, or null when there is nothing to warn about: the
 * thread is still running (or archived), it runs in a worktree or a group
 * (those carry their own branch state), it belongs to another machine, no
 * branch was recorded for it, the checkout's branch is unknown (detached or
 * not a repository), or both branches match.
 */
export function branchMismatch(
  thread: BranchNoticeThread | null | undefined,
  currentBranch: string | null | undefined,
  remote = false,
): BranchMismatch | null {
  if (!branchNoticeEligible(thread, remote)) return null;
  const threadBranch = thread!.branch!.trim();
  const current = currentBranch?.trim();
  if (!threadBranch || !current || threadBranch === current) return null;
  return { threadBranch, currentBranch: current };
}

/** The notice line, naming both branches and what sending does. */
export function branchNoticeText(mismatch: BranchMismatch): string {
  return `This thread last ran on ${mismatch.threadBranch} → now on ${mismatch.currentBranch}. Sending resumes it on ${mismatch.currentBranch}.`;
}

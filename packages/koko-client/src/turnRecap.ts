// The attention list's one-line turn recap (#178), shared by desktop and mobile:
// how the latest turn ended, how many files it changed and how long it ran.
import { formatDuration } from "./pullRequests.ts";
import type { TurnRecap, TurnRecapOutcome } from "./types.ts";

const OUTCOME: Record<TurnRecapOutcome, string> = {
  completed: "Done",
  waiting: "Waiting on you",
  failed: "Failed",
  stopped: "Stopped",
};

/** "Done · 3 files · 2m 05s". Unknown parts are left out, never shown as zero. */
export function turnRecapLine(recap: TurnRecap): string {
  const parts = [OUTCOME[recap.outcome] ?? "Done"];
  const files = recap.files_changed;
  if (files !== undefined) parts.push(files === 0 ? "No file changes" : files === 1 ? "1 file" : `${files} files`);
  if (recap.duration_ms !== undefined) parts.push(formatDuration(recap.duration_ms));
  return parts.join(" · ");
}

/** The recap a row shows: only while the thread needs attention for that turn (finished unseen, failed or waiting). */
export function visibleTurnRecap(recap: TurnRecap | undefined, needsAttention: boolean): string | null {
  return recap && needsAttention ? turnRecapLine(recap) : null;
}

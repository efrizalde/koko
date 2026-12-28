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
  if (files !== undefined && Number.isInteger(files) && files >= 0) {
    parts.push(files === 0 ? "No file changes" : files === 1 ? "1 file" : `${files} files`);
  }
  const duration = recap.duration_ms;
  if (duration !== undefined && Number.isFinite(duration) && duration >= 0) parts.push(formatDuration(duration));
  return parts.join(" · ");
}

/**
 * The recap a row shows: only while the thread needs attention for that turn
 * (finished unseen, failed or waiting), and only when no louder label already
 * names the state. A pending badge, a snooze wake time, damage or a running
 * turn supersedes it, so one quiet label wins and the title keeps its room.
 */
export function visibleTurnRecap(recap: TurnRecap | undefined, needsAttention: boolean, superseded = false): string | null {
  return recap && needsAttention && !superseded ? turnRecapLine(recap) : null;
}

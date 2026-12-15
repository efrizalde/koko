// Transcript density on mobile: how much tool activity a conversation shows,
// the same four per-device modes the desktop setting offers. Pure, so the row
// projection and its tests can import it without React Native. The stored
// choice lives in `transcriptDensity.ts`; this file only decides visibility.
//
//   all              every tool call, as today
//   hide-successful  a call shows while it runs and stays only if it fails
//   hide-all         no tool calls; failures still appear, and a live turn
//                    keeps its working indicator
//   minimal          hide-all, plus intermediate agent messages: the prompt
//                    and the final reply carry the turn
//
// Approvals, questions, and errors show in every mode. The final reply and
// the prompt are never passed through `densityBlockVisible`: the caller keeps
// them, so minimal cannot hide the answer it promises to show. Mobile has no
// in-transcript Find yet, so there is no hidden-content reveal to mirror here;
// filtering only changes row projection, never the blocks themselves.
import type { Block } from "../../../../packages/koko-client/src/transcript.ts";

export type TranscriptDensity = "all" | "hide-successful" | "hide-all" | "minimal";

export const DENSITY_MODES: readonly TranscriptDensity[] = [
  "all",
  "hide-successful",
  "hide-all",
  "minimal",
];

export const DENSITY_LABELS: Record<TranscriptDensity, string> = {
  all: "All",
  "hide-successful": "Hide successful",
  "hide-all": "Hide all",
  minimal: "Minimal",
};

export const DENSITY_DESCRIPTIONS: Record<TranscriptDensity, string> = {
  all: "Every tool call shows in the transcript.",
  "hide-successful": "A tool call shows while it runs and stays only if it fails.",
  "hide-all": "Tool calls stay out of the transcript; failures still appear.",
  minimal: "Only your prompt and the final reply carry the turn; failures still appear.",
};

/** A stored value back to a mode; anything unknown is the show-all default. */
export function normalizeTranscriptDensity(value: unknown): TranscriptDensity {
  return value === "hide-successful" || value === "hide-all" || value === "minimal"
    ? value
    : "all";
}

const taskActive = (status: string) =>
  status === "pending" || status === "running" || status === "waiting" || status === "stopping";
const taskFailed = (status: string) => status === "failed" || status === "interrupted";

/** A background task that ended badly: it stays visible in every mode. */
export const densityTaskFailed = (block: Block) =>
  block.kind === "runtime_task" && taskFailed(block.task.status);

/**
 * Whether one work block shows under `mode`. Errors and anything that waits
 * on the reader always show. Agent launches and messages to other threads are
 * exempted by the caller: they are delegations, not routine tool activity.
 */
export function densityBlockVisible(
  block: Block,
  mode: TranscriptDensity,
  liveThinkingId: string | null = null,
): boolean {
  if (mode === "all") return true;
  switch (block.kind) {
    case "tool":
      if (block.isError) return true;
      return mode === "hide-successful" ? !block.complete : false;
    case "runtime_task":
      if (taskFailed(block.task.status)) return true;
      return mode === "hide-successful" ? taskActive(block.task.status) : false;
    case "assistant":
      // Intermediate narration and reasoning hide only in minimal. Live
      // reasoning is the working indicator's companion, so it stays while it
      // streams in every mode.
      if (block.id === liveThinkingId) return true;
      return mode !== "minimal";
    default:
      return true;
  }
}

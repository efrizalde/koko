// Hold-to-record decisions for the composer camera (#653), kept pure so the
// permission, cap, and refusal rules are testable without a device. The
// camera component owns the native recorder; this module decides what a
// hold may do and what a finished clip may become.
import { formatBudgetBytes } from "../../../../packages/koko-client/src/attachmentBudget.ts";

/** Longest clip a hold can make, however much budget is left. */
export const MAX_VIDEO_SECONDS = 60;
/**
 * Recording bitrate handed to the camera. At 720p this keeps a full-length
 * clip near 19 MB, inside the per-file attachment cap, so the duration cap
 * and the size cap agree instead of one stranding the other.
 */
export const VIDEO_BITRATE = 2_500_000;
/** How long the shutter must be held before a tap becomes a recording. */
export const HOLD_TO_RECORD_MS = 350;

export interface RecordingCap {
  /** Bytes the recorder may write: the tighter of the file cap and the draft's remaining budget. */
  maxFileSize: number;
  /** Seconds the recorder may run at the recording bitrate within that size. */
  maxDuration: number;
}

/**
 * The caps for one recording beside the draft. `remainingBytes` is what the
 * per-message budget still allows; `perFileBytes` is the single-file cap.
 * A non-positive cap means there is no room to record at all.
 */
export function recordingCap(remainingBytes: number, perFileBytes: number): RecordingCap {
  // A nonsensical budget is no room at all. A NaN cap handed to the
  // recorder would pass every later comparison and record without limit.
  const room = (bytes: number) => (Number.isFinite(bytes) ? bytes : 0);
  const maxFileSize = Math.max(0, Math.min(room(remainingBytes), room(perFileBytes)));
  const bySize = Math.floor((maxFileSize * 8) / VIDEO_BITRATE);
  return {
    maxFileSize,
    maxDuration: Math.max(0, Math.min(MAX_VIDEO_SECONDS, bySize)),
  };
}

export type MicrophonePlan = "record-with-sound" | "ask-first" | "record-muted";

/**
 * What a hold does about the microphone. Access is asked for once: that hold
 * only asks, and holding again records. A denial (or a system setting that
 * cannot be asked again) records without sound rather than re-asking on
 * every hold or silently producing a clip the user thinks has narration.
 */
export function microphonePlan(input: {
  granted: boolean;
  canAskAgain: boolean;
  asked: boolean;
}): MicrophonePlan {
  if (input.granted) return "record-with-sound";
  if (input.canAskAgain && !input.asked) return "ask-first";
  return "record-muted";
}

export type ClipVerdict =
  | { action: "attach" }
  | { action: "discard" }
  | { action: "refuse"; reason: string };

/**
 * What a finished recording becomes. A discarded or interrupted recording
 * attaches nothing; an oversized one is refused before upload with its size
 * named; anything else attaches like a picked file.
 */
export function clipVerdict(input: {
  size?: number | null;
  maxFileSize: number;
  discarded: boolean;
}): ClipVerdict {
  if (input.discarded) return { action: "discard" };
  if (input.size != null && !Number.isFinite(input.size))
    return {
      action: "refuse",
      reason: "That recording could not be read, so nothing was attached. Hold the shutter to try again.",
    };
  if (input.size != null && input.size <= 0)
    return {
      action: "refuse",
      reason: "That recording came out empty, so nothing was attached. Hold the shutter to try again.",
    };
  // A nonsensical cap leaves no room; a NaN cap would pass every size.
  const cap = Number.isFinite(input.maxFileSize) && input.maxFileSize > 0 ? input.maxFileSize : 0;
  if (input.size != null && input.size > cap)
    return {
      action: "refuse",
      reason: `That video is ${formatBudgetBytes(input.size)}, over the ${formatBudgetBytes(cap)} left for attachments, so it was not attached. Record a shorter clip or remove an attachment.`,
    };
  return { action: "attach" };
}

/** The draft name and media type for a recorded clip, from the file the camera wrote. */
export function videoAttachment(uri: string, now: number): { name: string; mimeType: string } {
  const extension = uri.split(/[?#]/)[0]?.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase();
  if (extension === "mov") return { name: `Video-${now}.mov`, mimeType: "video/quicktime" };
  if (extension === "m4v") return { name: `Video-${now}.m4v`, mimeType: "video/x-m4v" };
  return { name: `Video-${now}.mp4`, mimeType: "video/mp4" };
}

/** Recording clock as `0:07` (or `1:05` past a minute). */
export function formatRecordingTime(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

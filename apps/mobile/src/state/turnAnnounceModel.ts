// Spoken turn status on mobile (#37), the same levels desktop speaks:
// - status: started, needs approval or input, finished, failed.
// - messages: status, plus completed agent messages as they land. The final
//   reply is never read: a message is held until later work proves it was
//   intermediate, and dropped when the turn ends.
// - everything: messages, plus the current step. Rapid steps coalesce: only
//   the latest pending step is spoken, after a short quiet window.
// Reasoning text is never announced. Snoozed and archived threads stay
// silent. Background announcements name the thread. Pure line choice here;
// `turnAnnounce.ts` wires live events to the platform announcement and keeps
// the level on this device.
import { firstLineQuote } from "../../../../packages/koko-client/src/notificationQuote.ts";
import { toolLine } from "../../../../packages/koko-client/src/toolActivity.ts";
import type { ToolCall } from "../../../../packages/koko-client/src/types.ts";

export type SpokenStatusLevel = "off" | "status" | "messages" | "everything";

export const SPOKEN_STATUS_LEVELS: readonly SpokenStatusLevel[] = [
  "off",
  "status",
  "messages",
  "everything",
];

/**
 * A stored choice read back defensively. The old on/off switch stored "on"
 * and "off": on meant the status level, so it still does. Anything unknown
 * falls back to status, the level that shipped as the default.
 */
export function normalizeSpokenStatusLevel(value: unknown): SpokenStatusLevel {
  if (value === "off" || value === false) return "off";
  if (value === "messages" || value === "everything") return value;
  return "status";
}

export function serializeSpokenStatusLevel(level: SpokenStatusLevel): string {
  return level;
}

/** The slice of a thread event the line choice reads. */
export interface SpokenStatusEvent {
  kind: string;
  thread_id: string;
  stop_reason?: string;
  quiet?: boolean;
  text?: string;
  origin?: { kind: string };
  call?: ToolCall;
}

/** Where an event sits, for naming and silence. */
export interface SpokenStatusContext {
  title: string;
  /** Not the thread on screen: the announcement names it. */
  background: boolean;
  /** Snoozed or archived: stays silent. */
  silenced: boolean;
}

const MESSAGE_CHARS = 240;

/**
 * Turns thread events into spoken lines at one level. Pure apart from the
 * held message and pending step it keeps per thread; the caller speaks the
 * returned lines and calls `flushStep` after a quiet window.
 */
export class TurnAnnouncer {
  private held = new Map<string, string>();
  private pendingSteps = new Map<string, string>();
  private readonly getLevel: () => SpokenStatusLevel;

  constructor(getLevel: () => SpokenStatusLevel) {
    this.getLevel = getLevel;
  }

  /** One thread's coalesced step, once. Null when none is pending for it. */
  flushStep(threadId: string): string | null {
    const step = this.pendingSteps.get(threadId) ?? null;
    this.pendingSteps.delete(threadId);
    // A level lowered while the step waited means it no longer speaks.
    return this.getLevel() === "everything" ? step : null;
  }

  /** Lines to speak now for one event. Steps return none; they coalesce. */
  handle(event: SpokenStatusEvent, ctx: SpokenStatusContext): string[] {
    const level = this.getLevel();
    if (ctx.silenced) {
      this.held.delete(event.thread_id);
      this.pendingSteps.delete(event.thread_id);
      return [];
    }
    if (level === "off" || level === "status") {
      // A level that does not speak messages drops a held one, so lowering
      // the level mid-turn cannot let it speak beside the next status line.
      this.held.delete(event.thread_id);
      this.pendingSteps.delete(event.thread_id);
      if (level === "off") return [];
    }
    const title = ctx.title.trim();
    const prefix = ctx.background ? `${title || "Thread"}: ` : "";
    const lines: string[] = [];
    // Later work proves a held message was intermediate, so it can speak.
    const releaseHeld = () => {
      const held = this.held.get(event.thread_id);
      if (held) {
        lines.push(held);
        this.held.delete(event.thread_id);
      }
    };
    switch (event.kind) {
      case "turn_started":
        this.held.delete(event.thread_id);
        this.pendingSteps.delete(event.thread_id);
        lines.push(`${prefix}Agent started.`);
        break;
      case "approval_requested":
        releaseHeld();
        this.pendingSteps.delete(event.thread_id);
        lines.push(`${prefix}Needs approval.`);
        break;
      case "user_input_requested":
        releaseHeld();
        this.pendingSteps.delete(event.thread_id);
        lines.push(`${prefix}Needs your input.`);
        break;
      case "turn_completed":
        // The held message, if any, was the final reply: never read it.
        this.held.delete(event.thread_id);
        this.pendingSteps.delete(event.thread_id);
        if (event.quiet) break;
        lines.push(
          event.stop_reason === "interrupted"
            ? `${prefix}Agent stopped.`
            : `${prefix}Agent finished.`,
        );
        break;
      case "turn_failed":
        this.held.delete(event.thread_id);
        this.pendingSteps.delete(event.thread_id);
        lines.push(`${prefix}Agent failed.`);
        break;
      case "assistant_message_completed": {
        if (level === "status" || event.origin?.kind !== "root") break;
        releaseHeld();
        const quote = firstLineQuote(event.text ?? "", MESSAGE_CHARS);
        if (quote) this.held.set(event.thread_id, `${prefix}${quote}`);
        break;
      }
      case "tool_call_started": {
        if (level === "status" || event.origin?.kind !== "root" || !event.call) break;
        releaseHeld();
        if (level === "everything") {
          const line = toolLine(event.call, false);
          const step = `${line.verb} ${line.detail}`.trim();
          if (step) this.pendingSteps.set(event.thread_id, `${prefix}${step}.`);
        }
        break;
      }
      default:
        break;
    }
    return lines;
  }
}

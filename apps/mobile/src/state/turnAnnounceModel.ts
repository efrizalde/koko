// Spoken turn status on mobile (#37), the status level desktop already
// speaks: started, needs approval or input, finished, failed. Pure line
// choice here; `turnAnnounce.ts` wires live events to the platform
// announcement and keeps the on/off choice on this device. Reasoning and
// message text are never announced. Background threads are named, the open
// thread is not, and snoozed or archived threads stay silent.

/** The slice of a thread event the line choice reads. */
export interface SpokenStatusEvent {
  kind: string;
  stop_reason?: string;
  quiet?: boolean;
}

/** Where an event sits, for naming and silence. */
export interface SpokenStatusContext {
  title: string;
  /** Not the thread on screen: the announcement names it. */
  background: boolean;
  /** Snoozed or archived: stays silent. */
  silenced: boolean;
}

/** A stored choice read back defensively: only an explicit off is off. */
export function normalizeSpokenStatus(value: unknown): boolean {
  return value !== "off" && value !== false;
}

export function serializeSpokenStatus(enabled: boolean): string {
  return enabled ? "on" : "off";
}

/** The line to speak for one event, or null when this event stays silent. */
export function spokenStatusLine(
  event: SpokenStatusEvent,
  ctx: SpokenStatusContext,
): string | null {
  if (ctx.silenced) return null;
  const prefix = ctx.background ? `${ctx.title || "Thread"}: ` : "";
  switch (event.kind) {
    case "turn_started":
      return `${prefix}Agent started.`;
    case "approval_requested":
      return `${prefix}Needs approval.`;
    case "user_input_requested":
      return `${prefix}Needs your input.`;
    case "turn_completed":
      if (event.quiet) return null;
      return event.stop_reason === "interrupted"
        ? `${prefix}Agent stopped.`
        : `${prefix}Agent finished.`;
    case "turn_failed":
      return `${prefix}Agent failed.`;
    default:
      return null;
  }
}

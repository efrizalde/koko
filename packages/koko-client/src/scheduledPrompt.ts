// A scheduled run's prompt (#393): the daemon stores a `system_row` part of
// kind `schedule` in front of the prompt text, and that stored origin is the
// only classification either client uses. A human message that merely reads
// like a schedule prompt is never folded. Both clients render the row as one
// quiet caption naming the schedule and keep the prompt folded until it is
// expanded in place; question navigation skips these prompts entirely.
import type { ContentPart, SystemRowPart } from "./types.ts";

/** The schedule origin row of a message, when a schedule started it. */
export function scheduleRow(parts: readonly ContentPart[]): SystemRowPart | undefined {
  return parts.find(
    (part): part is SystemRowPart => part.type === "system_row" && part.kind === "schedule",
  );
}

/** Whether this message is a scheduled run's prompt, from its stored origin. */
export const isScheduledPrompt = (parts: readonly ContentPart[]): boolean =>
  scheduleRow(parts) !== undefined;

/** The caption a screen reader announces, with the fold's state. */
export const scheduleCaptionLabel = (row: SystemRowPart, expanded: boolean): string =>
  `${row.text}. Prompt ${expanded ? "expanded" : "collapsed"}`;

// Why an approval ended without the user answering, as both clients read the
// recorded decision. The daemon closes a card nobody answered with one of
// these fixed reasons; anything else on a deny is the user's own decline
// (their note, or no note). A card that ended this way must never read as
// the user declining it.
import type { ApprovalDecision } from "./types.ts";

export type ApprovalEndKind =
  | "timed_out"
  | "turn_ended"
  | "daemon_restarted"
  | "withdrawn"
  | "unavailable"
  | "auto_blocked"
  | "released"
  | "system_aborted"
  | "plan_mode";

// The same fixed causes the daemon maps for the model in
// `approval_end_message`; keep the two lists in step.
const END_KINDS: Record<string, ApprovalEndKind> = {
  "timed out": "timed_out",
  "turn ended": "turn_ended",
  "the turn ended": "turn_ended",
  "daemon restarted": "daemon_restarted",
  "withdrawn by provider": "withdrawn",
  "no active turn": "unavailable",
  "forked before it was answered": "unavailable",
  "command exited": "unavailable",
  "auto-blocked": "auto_blocked",
  "blocked by automatic review": "auto_blocked",
  "host released": "released",
  "thread archived": "released",
  "system abort": "system_aborted",
  "system-aborted": "system_aborted",
  "aborted by the system": "system_aborted",
  "Nobody is available to grant permission in this unattended scheduled run. Do not retry this, ask again, or work around it; stop and report that permission is needed.": "unavailable",
  "Koko is collecting a handoff; tools are not available.": "unavailable",
};

/** How a deny ended without the user, or null when the user declined (or there is no deny). */
export function approvalEndKind(decision: ApprovalDecision | null): ApprovalEndKind | null {
  if (decision?.decision !== "deny") return null;
  const reason = (decision.reason ?? "").trim();
  // Own keys only: a decline note like "constructor" is the user's words,
  // not a fixed end reason inherited from Object.prototype.
  if (Object.hasOwn(END_KINDS, reason)) return END_KINDS[reason]!;
  // The daemon's Plan mode refusal names the tool, so it cannot be a fixed
  // key. Its shape is fixed, and it is Koko refusing, not the user.
  if (reason.startsWith("Plan mode: ") && reason.includes(" is refused.")) return "plan_mode";
  return null;
}

/** The row prefix for a card that ended without the user ("Timed out waiting to approve"), or null for a decline. */
export function approvalEndLabel(decision: ApprovalDecision | null): string | null {
  switch (approvalEndKind(decision)) {
    case "timed_out": return "Timed out waiting to approve";
    case "turn_ended": return "Approval ended with the turn:";
    case "daemon_restarted": return "Approval ended when Koko restarted:";
    case "withdrawn": return "Approval withdrawn:";
    case "unavailable": return "Approval unavailable:";
    case "auto_blocked": return "Blocked by automatic review:";
    case "released": return "Approval released:";
    case "system_aborted": return "Stopped by the system:";
    case "plan_mode": return "Refused in Plan mode:";
    default: return null;
  }
}

/** Fixed sentences a harness already puts in the denied tool result. Repeating one in the follow-up note shows the same cause twice. */
const FIXED_DENIALS = [
  "The user declined this action.",
  "The user declined this tool call.",
  "The user declined.",
  "The user rejected this tool call.",
];

/** `text` with a leading fixed denial sentence removed; the rest (the user's own words) is kept. */
export function stripFixedDenial(text: string): string {
  let rest = text.trim();
  for (const fixed of FIXED_DENIALS) {
    if (rest.toLowerCase().startsWith(fixed.toLowerCase())) {
      rest = rest.slice(fixed.length).trim();
      break;
    }
  }
  return rest;
}

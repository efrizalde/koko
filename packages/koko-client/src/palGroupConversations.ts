// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Pal group conversations (#248) as clients show them: a plan card's status line, its steps and the actions the plan
// allows now (the upstream plan actions), the "Keep talking" line of a round the Pals added by themselves, and the composer's
// attachment checks. Pure: no store, no transport.

import {
  PAL_GROUP_ATTACHMENTS_MAX,
  PAL_GROUP_KEEP_TALKING_MAX_ROUNDS,
  type PalGroup,
  type PalGroupAttachment,
  type PalGroupPlan,
  type PalGroupPlanAction,
  type PalGroupPlanStepStatus,
  type PalId,
} from "./types.ts";

/** The actions a plan card offers now, in button order (the first is the main one). */
export function planActions(plan: PalGroupPlan | null | undefined): PalGroupPlanAction[] {
  if (!plan) return [];
  const current = plan.current_step ?? null;
  const step = current === null ? undefined : plan.steps[current];
  switch (plan.status ?? "proposed") {
    case "proposed":
      return ["start", "dismiss"];
    case "running":
      return ["stop"];
    case "waiting":
      if (step?.status === "failed") return ["retry", "dismiss"];
      if (step?.status === "done" && current !== null && current + 1 < plan.steps.length) return ["continue", "dismiss"];
      return ["dismiss"];
    default:
      return [];
  }
}

/** A plan action's button label. */
export function planActionLabel(action: PalGroupPlanAction): string {
  switch (action) {
    case "start":
      return "Start";
    case "dismiss":
      return "Dismiss";
    case "continue":
      return "Next step";
    case "retry":
      return "Try again";
    case "stop":
      return "Stop";
  }
}

/** The line under a plan card's title. */
export function planStatusLine(plan: PalGroupPlan, nameOf: (palId: PalId) => string): string {
  const total = plan.steps.length;
  const current = plan.current_step ?? 0;
  const step = plan.steps[current];
  switch (plan.status ?? "proposed") {
    case "proposed":
      return `${nameOf(plan.organizer_pal_id)} proposed ${total} ${total === 1 ? "step" : "steps"}. Start it, or reply to change it.`;
    case "running":
      return `Step ${current + 1} of ${total}: ${step ? nameOf(step.pal_id) : "A Pal"} is working.`;
    case "waiting":
      return step?.status === "failed"
        ? `Step ${current + 1} didn't finish. Try again, or reply to say what to change.`
        : `Step ${current + 1} of ${total} is done. Reply to ask for changes.`;
    case "done":
      return "Every step is done.";
    case "cancelled":
      return "This plan was ended.";
  }
}

/** A step's status, as a short label. */
export function stepStatusLabel(status: PalGroupPlanStepStatus | undefined): string {
  switch (status ?? "pending") {
    case "pending":
      return "Up next";
    case "running":
      return "Working";
    case "done":
      return "Done";
    case "failed":
      return "Didn't finish";
  }
}

/** The line a round "Keep talking" added shows, or null for a round the user started. */
export function keepTalkingLine(group: PalGroup | null | undefined): string | null {
  const auto = group?.round?.auto_round ?? 0;
  if (auto <= 0) return null;
  return `Keep talking: round ${auto} of ${PAL_GROUP_KEEP_TALKING_MAX_ROUNDS}`;
}

/** Why the composer's attachments can't be sent, or null. */
export function attachmentProblem(count: number): string | null {
  return count > PAL_GROUP_ATTACHMENTS_MAX ? `Attach up to ${PAL_GROUP_ATTACHMENTS_MAX} files to one message` : null;
}

/** A file's size, short: "820 B", "14 KB", "3.2 MB". */
export function fileSize(bytes: number | undefined): string {
  const size = Math.max(0, bytes ?? 0);
  if (size < 1024) return `${size} B`;
  // Just under a megabyte rounds to 1024 KB; read it as 1.0 MB instead.
  if (size < 1024 * 1024 - 512) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** Whether an attachment shows as an image. */
export function isImageAttachment(attachment: PalGroupAttachment): boolean {
  return attachment.media_type.startsWith("image/");
}

/** Add uploads to the composer's list, once each (by asset), keeping the order they were picked in. */
export function addAttachments(held: readonly PalGroupAttachment[], added: readonly PalGroupAttachment[]): PalGroupAttachment[] {
  const out = [...held];
  for (const attachment of added) if (!out.some((a) => a.asset_id === attachment.asset_id)) out.push(attachment);
  return out;
}

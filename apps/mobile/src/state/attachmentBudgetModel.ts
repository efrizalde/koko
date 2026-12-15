// The mobile composer's side of the shared per-message attachment budget
// (`attachmentBudget.ts` in the shared client): what the draft already
// carries, and which of a batch of picked files fit beside it. Files that
// do not fit are refused by name before they stage or upload, so the limit
// is never a surprise failure at send time. A file whose size the picker
// did not report counts toward the count and joins the byte total once its
// upload lands and the daemon reports its size.
import {
  checkBudget,
  type BudgetUsage,
} from "../../../../packages/koko-client/src/attachmentBudget.ts";

export type { BudgetUsage };

/** What a draft carries: its attachment parts plus its pre-uploads. */
export function draftBudgetUsage(
  parts: readonly { type: string; size?: number }[],
  uploads: readonly { size?: number }[],
): BudgetUsage {
  const attachments = parts.filter((part) => part.type === "attachment");
  return {
    count: attachments.length + uploads.length,
    bytes:
      attachments.reduce((sum, part) => sum + (part.size ?? 0), 0) +
      uploads.reduce((sum, upload) => sum + (upload.size ?? 0), 0),
  };
}

export interface PickedFile {
  name: string;
  size?: number;
}

export interface Admission {
  /** The picked files that fit, in pick order. */
  accepted: PickedFile[];
  /** The picked files refused, each with the budget's reason. */
  refused: { name: string; reason: string }[];
  /** The draft's usage once the accepted files join it. */
  usage: BudgetUsage;
}

/** Admit picked files one by one beside `current`; a refused file does not stop the rest. */
export function admitFiles(current: BudgetUsage, files: readonly PickedFile[]): Admission {
  const accepted: PickedFile[] = [];
  const refused: { name: string; reason: string }[] = [];
  let usage = current;
  for (const file of files) {
    const verdict = checkBudget(usage, { count: 1, bytes: file.size ?? 0 });
    if (verdict.ok) {
      accepted.push(file);
      usage = { count: usage.count + 1, bytes: usage.bytes + (file.size ?? 0) };
    } else {
      refused.push({ name: file.name, reason: verdict.reason });
    }
  }
  return { accepted, refused, usage };
}

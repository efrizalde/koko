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

/**
 * A reported size the budget can use. Anything else (missing, negative, or
 * not finite) is an unreported size: it counts toward the count alone, like
 * a picker that gave no size, and never poisons the byte total. A NaN total
 * would pass every later budget comparison and admit files without limit.
 */
const knownBytes = (size: number | undefined): number =>
  size !== undefined && Number.isFinite(size) && size > 0 ? size : 0;

/** The draft usage admission starts from, with the same guard applied. */
const knownUsage = (usage: BudgetUsage): BudgetUsage => ({
  count: Number.isFinite(usage.count) && usage.count > 0 ? usage.count : 0,
  bytes: knownBytes(usage.bytes),
});

/** A refused file is named in the notice; a blank name reads as the generic attachment. */
const refusedName = (name: string | null | undefined): string =>
  name?.trim() ? name : "Attachment";

/** What a draft carries: its attachment parts plus its pre-uploads. */
export function draftBudgetUsage(
  parts: readonly { type: string; size?: number }[],
  uploads: readonly { size?: number }[],
): BudgetUsage {
  const attachments = parts.filter((part) => part.type === "attachment");
  return {
    count: attachments.length + uploads.length,
    bytes:
      attachments.reduce((sum, part) => sum + knownBytes(part.size), 0) +
      uploads.reduce((sum, upload) => sum + knownBytes(upload.size), 0),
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

export interface SeededAdmission<T> {
  /** The parts that join the draft, in seed order. */
  accepted: T[];
  /** The attachment parts refused, each with the budget's reason. */
  refused: { name: string; reason: string }[];
  /** The draft's usage once the accepted attachments join it. */
  usage: BudgetUsage;
}

/**
 * Admit parts seeded into the composer from elsewhere (context added on
 * another screen) beside `current`. Attachment parts count against the
 * same budget as picked files and are refused by name when they do not
 * fit; every other part joins as before.
 */
export function admitSeededParts<T extends { type: string; name?: string | null; size?: number }>(
  current: BudgetUsage,
  parts: readonly T[],
): SeededAdmission<T> {
  const accepted: T[] = [];
  const refused: { name: string; reason: string }[] = [];
  let usage = knownUsage(current);
  for (const part of parts) {
    if (part.type !== "attachment") {
      accepted.push(part);
      continue;
    }
    const bytes = knownBytes(part.size);
    const verdict = checkBudget(usage, { count: 1, bytes });
    if (verdict.ok) {
      accepted.push(part);
      usage = { count: usage.count + 1, bytes: usage.bytes + bytes };
    } else {
      refused.push({ name: refusedName(part.name), reason: verdict.reason });
    }
  }
  return { accepted, refused, usage };
}

/** Admit picked files one by one beside `current`; a refused file does not stop the rest. */
export function admitFiles(current: BudgetUsage, files: readonly PickedFile[]): Admission {
  const accepted: PickedFile[] = [];
  const refused: { name: string; reason: string }[] = [];
  let usage = knownUsage(current);
  for (const file of files) {
    const bytes = knownBytes(file.size);
    const verdict = checkBudget(usage, { count: 1, bytes });
    if (verdict.ok) {
      accepted.push(file);
      usage = { count: usage.count + 1, bytes: usage.bytes + bytes };
    } else {
      refused.push({ name: refusedName(file.name), reason: verdict.reason });
    }
  }
  return { accepted, refused, usage };
}

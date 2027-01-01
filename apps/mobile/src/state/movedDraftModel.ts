// The unsent draft of a thread that finished moving to another machine, held
// for the thread it continues as. The composer that held the draft (open, or
// still in the navigation stack) hands its snapshot here once per move; the
// continued thread's composer takes it and merges it beside whatever is
// already drafted there, so neither draft is overwritten. Attachments whose
// upload could not move machines ride as `staleAttachments`, named in the
// composer for re-attach instead of vanishing. Quote chips and staged
// uploads live in their own stores and carry separately (`movedDraft.ts`).
// Kept free of React Native so the rules are testable in Node.
import type { DraftAttachment } from "./attachmentMentions.ts";
import { failedSendTextRestore } from "./composerDraftModel.ts";
import type { FoldedPaste } from "./largePaste.ts";
import type { ContentPart } from "./protocol.ts";

export interface MovedDraft {
  /** The departed thread the draft was typed in; its attachments uploaded there. */
  fromThreadId: string;
  text: string;
  attachments: DraftAttachment[];
  foldedPastes: FoldedPaste[];
  selectedParts: ContentPart[];
  /** Attachments that could not move machines; the composer flags each by name. */
  staleAttachments: DraftAttachment[];
}

export interface DraftSnapshot {
  text: string;
  attachments: DraftAttachment[];
  foldedPastes: FoldedPaste[];
  selectedParts: ContentPart[];
}

/** Whether a composer snapshot holds anything worth carrying to another chat id. */
export function draftSnapshotHasContent(snapshot: DraftSnapshot): boolean {
  return !!(
    snapshot.text.trim() ||
    snapshot.attachments.length ||
    snapshot.foldedPastes.length ||
    snapshot.selectedParts.length
  );
}

/** The once-only carry key for a chat an older daemon made under its own id (#558). */
export function adoptedDraftOperation(fromThreadId: string, toThreadId: string): string {
  return `adopted:${fromThreadId}:${toThreadId}`;
}

const assetId = (entry: DraftAttachment): string | null =>
  entry.part.type === "attachment" ? entry.part.asset_id : null;

function unionAttachments(
  held: readonly DraftAttachment[],
  carried: readonly DraftAttachment[],
): DraftAttachment[] {
  const seen = new Set(held.map(assetId).filter((id) => id !== null));
  return [
    ...held,
    ...carried.filter((entry) => {
      const id = assetId(entry);
      if (id === null) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }),
  ];
}

/** Two drafts of one thread meeting: the held text stays first, the carried text follows. */
export function mergeMovedDraft(
  held: DraftSnapshot,
  carried: MovedDraft,
): DraftSnapshot & { staleAttachments: DraftAttachment[] } {
  const { text, sentPasteShift } = failedSendTextRestore(held.text, carried.text);
  const pastesAppended = text !== held.text || !held.text.trim();
  const pasteIds = new Set(held.foldedPastes.map((paste) => paste.id));
  return {
    text,
    attachments: unionAttachments(held.attachments, carried.attachments),
    foldedPastes: [
      ...held.foldedPastes,
      ...(pastesAppended
        ? carried.foldedPastes
            .filter((paste) => !pasteIds.has(paste.id))
            .map((paste) => ({ ...paste, at: paste.at + sentPasteShift }))
        : []),
    ],
    selectedParts: [
      ...held.selectedParts,
      ...carried.selectedParts.filter((part) => !held.selectedParts.includes(part)),
    ],
    staleAttachments: carried.staleAttachments,
  };
}

const held = new Map<string, MovedDraft>();
const carriedOperations = new Set<string>();
const listeners = new Set<() => void>();

function publish() {
  for (const listener of listeners) listener();
}

export function subscribeMovedDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hasMovedDraft(threadId: string): boolean {
  return held.has(threadId);
}

/**
 * Hold a departed thread's draft for the thread it continues as. Once per
 * move operation: a replayed list, a reconnect, or the same composer
 * remounting cannot carry it twice. A second carry for the same continued
 * thread (the thread moved again) merges beside the first.
 */
export function carryMovedDraft(
  toThreadId: string,
  operationId: string,
  draft: MovedDraft,
): boolean {
  if (carriedOperations.has(operationId)) return false;
  carriedOperations.add(operationId);
  const existing = held.get(toThreadId);
  if (existing) {
    const merged = mergeMovedDraft(existing, draft);
    held.set(toThreadId, {
      ...existing,
      ...merged,
      staleAttachments: unionAttachments(existing.staleAttachments, draft.staleAttachments),
    });
  } else {
    held.set(toThreadId, draft);
  }
  publish();
  return true;
}

/** Attachments that could not move machines, held for the continued composer to name. */
export function holdStaleMovedAttachments(
  toThreadId: string,
  fromThreadId: string,
  stale: readonly DraftAttachment[],
) {
  if (!stale.length) return;
  const existing = held.get(toThreadId);
  held.set(toThreadId, {
    fromThreadId,
    text: existing?.text ?? "",
    attachments: existing?.attachments ?? [],
    foldedPastes: existing?.foldedPastes ?? [],
    selectedParts: existing?.selectedParts ?? [],
    staleAttachments: unionAttachments(existing?.staleAttachments ?? [], stale),
  });
  publish();
}

/** What was carried to `threadId`, once. */
export function takeMovedDraft(threadId: string): MovedDraft | undefined {
  const draft = held.get(threadId);
  if (draft) {
    held.delete(threadId);
    publish();
  }
  return draft;
}

// When a thread finishes moving to another machine, the parts of its unsent
// draft that live in stores follow it to the thread it continues as, whether
// or not that thread is open: quote chips (`quoteChipsModel.ts`) and staged
// attachment uploads (`attachmentUploads.ts`). The composer's own snapshot
// (text, held attachments, folded pastes) carries from the composer itself
// (`movedDraftModel.ts`). Only a confirmed departure carries: a move that
// fails or is kept here leaves everything where it was, and each move
// operation carries once, so a reconnect or a replayed list cannot
// duplicate the draft.
import { draftCarryTarget } from "../../../../packages/koko-client/src/continueOn";
import { attachmentQueue } from "./attachmentUploads";
import { transferAsset } from "./machineRequests";
import {
  adoptedDraftOperation,
  carryMovedDraft,
  draftSnapshotHasContent,
  holdStaleMovedAttachments,
  type DraftSnapshot,
} from "./movedDraftModel";
import { carryQuoteChips } from "./quoteChipsModel";
import { getState, subscribeApp } from "./runtime";

const carriedOperations = new Set<string>();
let started = false;
let scanned: unknown = null;

/**
 * Staged uploads follow the draft. One still uploading, queued, or failed
 * keeps its staged copy and uploads to the continued thread's machine
 * instead. One already uploaded lives on the machine the thread left, so
 * its bytes move across; when they cannot, the file is held for the
 * continued composer to name for re-attach instead of vanishing.
 */
async function carryUploads(fromThreadId: string, toThreadId: string, sameMachine = false) {
  const source = attachmentQueue(`thread:${fromThreadId}`);
  const target = attachmentQueue(`thread:${toThreadId}`);
  for (const entry of [...source.entries()]) {
    const detached = source.detach(entry.id);
    if (!detached) continue;
    const meta = { ...detached.meta, owner: { threadId: toThreadId } };
    if (detached.state !== "done" || !detached.result) {
      target.add(detached.id, meta, detached.state === "failed" ? { failed: true } : undefined);
      continue;
    }
    if (sameMachine) {
      // The chat only changed id on the same machine: the finished upload is
      // already where the continued composer sends, so it moves as-is.
      target.add(detached.id, meta, { result: detached.result });
      continue;
    }
    const moved = await transferAsset(
      detached.result,
      { threadId: fromThreadId },
      { threadId: toThreadId },
    );
    if (moved) {
      target.add(detached.id, meta, {
        result: {
          type: "attachment",
          asset_id: moved.id,
          name: moved.name,
          media_type: moved.media_type,
          size: moved.size,
        },
      });
    } else {
      holdStaleMovedAttachments(toThreadId, fromThreadId, [
        { part: detached.result, label: detached.meta.label },
      ]);
    }
  }
}

function scan() {
  const threads = getState().threads;
  if (threads === scanned) return;
  scanned = threads;
  for (const thread of threads) {
    const target = draftCarryTarget(thread);
    if (!target || carriedOperations.has(target.operationId)) continue;
    carriedOperations.add(target.operationId);
    carryQuoteChips(thread.id, target.threadId);
    void carryUploads(thread.id, target.threadId).catch(() => {
      // Each file that cannot move is named through the stale hold above; a
      // failure here leaves the rest of the draft carried, never duplicated.
    });
  }
}

/** Start watching for finished moves. Runs once; the composer calls it like the quote chip restore. */
export function ensureMovedDraftCarry() {
  if (started) return;
  started = true;
  subscribeApp(scan);
  scan();
}

/**
 * An older daemon made a retried chat under its own id (#558): the whole
 * unsent draft follows to that id on the same machine. The composer snapshot
 * merges beside any draft already there through the moved-draft store, quote
 * chips carry from their store, and staged uploads rekey whole. Once per
 * adopted pair, so a remounted page cannot carry it twice.
 */
export function carryAdoptedDraft(
  fromThreadId: string,
  toThreadId: string,
  snapshot: DraftSnapshot,
): boolean {
  if (fromThreadId === toThreadId) return false;
  const carried =
    !draftSnapshotHasContent(snapshot) ||
    carryMovedDraft(toThreadId, adoptedDraftOperation(fromThreadId, toThreadId), {
      fromThreadId,
      ...snapshot,
      staleAttachments: [],
    });
  if (!carried) return false;
  carryQuoteChips(fromThreadId, toThreadId);
  void carryUploads(fromThreadId, toThreadId, true).catch(() => {
    // A file that cannot rekey stays named by its queue entry under the old
    // id; the rest of the draft still carried, never duplicated.
  });
  return true;
}

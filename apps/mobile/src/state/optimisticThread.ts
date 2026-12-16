// Optimistic pin / archive / unarchive (#711): a write the lists show patches
// the listed row at once, before the owning machine answers, so a slow or
// briefly away machine never leaves the row sitting unchanged after the tap.
// The patch is an overlay on the listed rows, not a write to them: live
// events and list refreshes keep landing underneath it, and when the write
// settles the overlay comes off and whatever the machine last said is what
// shows. That is the reconciliation on success (the answer and the refresh
// after it already replaced the row) and the rollback on failure (only the
// patched fields revert, to the row as it now stands, so a row that changed
// meanwhile keeps its newer fields). A thread no list holds is a no-op: the
// write still goes out, nothing is patched.

/** The fields a pin, archive or unarchive write changes on the listed row. */
export type ThreadRowPatch = { pinned?: boolean; status?: string };

/** The slice of a listed thread the model reads. */
export type PatchableThread = { id: string; pinned: boolean; status: string };

/** One in-flight patch: the row it shows on, and the fields it shows. */
export interface OptimisticThreadPatch {
  threadId: string;
  patch: ThreadRowPatch;
}

const FIELDS = ["pinned", "status"] as const;

/**
 * Start patching `listed` (the row as the machine last listed it) toward
 * `patch`, over any patches already in flight for the same thread. Returns
 * null when the thread is not listed, or the row already shows the patched
 * values: either way there is nothing to show early.
 */
export function beginThreadPatch(
  listed: PatchableThread | undefined,
  patch: ThreadRowPatch,
  inFlight: readonly OptimisticThreadPatch[],
): OptimisticThreadPatch | null {
  if (!listed) return null;
  const shown = applyThreadPatches([listed], inFlight)[0]!;
  const changes = FIELDS.some((field) => patch[field] !== undefined && shown[field] !== patch[field]);
  return changes ? { threadId: listed.id, patch } : null;
}

/**
 * The rows as the lists show them: each in-flight patch folded over its row,
 * in the order the writes started. Rows no patch touches keep their objects,
 * and the list itself is returned unchanged when no patch applies.
 */
export function applyThreadPatches<T extends PatchableThread>(
  rows: readonly T[],
  patches: readonly OptimisticThreadPatch[],
): readonly T[] {
  if (!patches.length) return rows;
  let next: T[] | null = null;
  for (let at = 0; at < rows.length; at++) {
    const row = rows[at]!;
    let shown = row;
    for (const entry of patches)
      if (entry.threadId === row.id) shown = { ...shown, ...entry.patch };
    if (shown === row) continue;
    if (FIELDS.every((field) => shown[field] === row[field])) continue;
    next ??= [...rows];
    next[at] = shown;
  }
  return next ?? rows;
}

// ---- the session's in-flight patches, shared by the actions and every list ----

let session: OptimisticThreadPatch[] = [];
const listeners = new Set<() => void>();

function publish() {
  listeners.forEach((fn) => fn());
}

/** The patches the lists currently fold over their rows. */
export function optimisticThreadPatches(): readonly OptimisticThreadPatch[] {
  return session;
}

export function subscribeOptimisticThreads(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * Run a pin, archive or unarchive write showing `patch` on the listed row
 * from the moment it starts. `listed` is the row as the machine last listed
 * it, or undefined when no list holds the thread (then nothing patches).
 * However the write settles, the patch comes off: on success the machine's
 * answer and refresh underneath are the row, on failure the row underneath
 * is the rollback, newer fields and all. The write's own result or refusal
 * passes through untouched, so callers keep their toasts.
 */
export async function optimisticThreadWrite<T>(
  listed: PatchableThread | undefined,
  patch: ThreadRowPatch,
  write: () => Promise<T>,
): Promise<T> {
  const entry = beginThreadPatch(listed, patch, session);
  if (entry) {
    session = [...session, entry];
    publish();
  }
  try {
    return await write();
  } finally {
    if (entry && session.includes(entry)) {
      session = session.filter((held) => held !== entry);
      publish();
    }
  }
}

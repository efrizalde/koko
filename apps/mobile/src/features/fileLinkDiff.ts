// "Open diff" from a chat file link: the latest turn that changed the linked
// file. Checkpoints are read fresh on every ask, so the action appears as soon
// as a turn lands, without re-entering the thread. Turns are checked newest
// first and the search stops rather than guessing when a turn is ambiguous or
// its file list was truncated (see fileDiffMatch in the shared client).
import { turnDiffDecision } from "../../../../packages/koko-client/src/fileDiffMatch";
import type { Diff } from "../state/protocol";
import { rpc } from "../state/runtime";
import { cacheTurnDiff, cachedTurnDiff, turnDiffKey } from "../state/turnDiffs";

export interface FileLinkDiff {
  turnId: string;
  /** The changed file's path in that turn, for the review surface. */
  path: string;
}

export async function findFileLinkDiff(
  threadId: string,
  path: string,
): Promise<FileLinkDiff | null> {
  // The plain tap's resolution first, so a link written from a subfolder or
  // as a bare name still finds its changed file. A path the daemon cannot
  // place (missing, outside, several files) is matched as written, where the
  // ambiguous case refuses on its own.
  let resolved = path;
  try {
    const result = await rpc("threads.files.resolve", { thread_id: threadId, paths: [path] });
    resolved = result.paths[0] ?? path;
  } catch {
    // An older daemon without resolve: match the link as written.
  }
  let checkpoints;
  try {
    checkpoints = (await rpc("threads.checkpoints", { thread_id: threadId })).checkpoints;
  } catch {
    return null;
  }
  for (const checkpoint of [...checkpoints].reverse()) {
    const key = turnDiffKey(threadId, checkpoint.turn_id);
    // A turn still running has no settled diff to cache; read it fresh so a
    // change it just made is offered without waiting for the turn to end.
    let diff: Diff | null | undefined = checkpoint.after ? cachedTurnDiff(key) : undefined;
    if (!diff) {
      try {
        diff = await rpc("threads.diff", {
          thread_id: threadId,
          turn_id: checkpoint.turn_id,
          include_patch: false,
        });
      } catch {
        // This turn cannot be read, so an older one must not win by default.
        return null;
      }
      if (checkpoint.after) cacheTurnDiff(key, diff);
    }
    const decision = turnDiffDecision(
      diff.files,
      resolved,
      !!diff.patch_truncated || !!checkpoint.incomplete,
    );
    if (decision.kind === "match")
      return { turnId: checkpoint.turn_id, path: decision.file.path };
    if (decision.kind === "stop") return null;
  }
  return null;
}

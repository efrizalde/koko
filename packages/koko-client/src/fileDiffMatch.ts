// Which changed file a chat file link names, shared by the clients that offer
// "Open diff" from a link. An exact path (or a renamed file's old path) wins.
// A shorter spelling, down to a bare name, matches only when exactly one
// changed file ends with it: several candidates refuse rather than guess.
// An absolute path matches the longest changed path it ends with, so a link
// written from the workspace root still finds its file.

export interface ChangedFileLike {
  path: string;
  old_path?: string | null;
}

export type ChangedFileMatch<T extends ChangedFileLike> =
  | { kind: "match"; file: T; exact: boolean }
  | { kind: "ambiguous" }
  | { kind: "none" };

/** One spelling for comparison: forward slashes, `.` and `..` folded away. */
export function normalizeDiffPath(path: string): string {
  const absolute = /^(?:\/|[a-z]:\/)/i.test(path.replace(/\\/g, "/"));
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts.at(-1) !== "..") parts.pop();
      else if (!absolute) parts.push(part);
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

function namesOf(file: ChangedFileLike): string[] {
  const names = [normalizeDiffPath(file.path)];
  if (file.old_path) {
    const old = normalizeDiffPath(file.old_path);
    if (old && old !== names[0]) names.push(old);
  }
  return names;
}

export function changedFileMatch<T extends ChangedFileLike>(
  files: readonly T[],
  path: string,
): ChangedFileMatch<T> {
  const wanted = normalizeDiffPath(path);
  if (!wanted) return { kind: "none" };
  const exact = files.filter((file) => namesOf(file).includes(wanted));
  if (exact.length === 1) return { kind: "match", file: exact[0]!, exact: true };
  if (exact.length > 1) return { kind: "ambiguous" };

  const suffix = files.filter((file) =>
    namesOf(file).some((name) => name.endsWith(`/${wanted}`)),
  );
  if (suffix.length === 1) return { kind: "match", file: suffix[0]!, exact: false };
  if (suffix.length > 1) return { kind: "ambiguous" };

  // An absolute link names its file from the root: the changed path it ends
  // with, longest first so `lib/a.ts` beats a root `a.ts` for `/repo/lib/a.ts`.
  if (/^(?:\/|[a-z]:[\\/])/i.test(path)) {
    let best: T | null = null;
    let bestLength = 0;
    let tied = false;
    for (const file of files) {
      for (const name of namesOf(file)) {
        if (!wanted.endsWith(`/${name}`)) continue;
        if (name.length > bestLength) {
          best = file;
          bestLength = name.length;
          tied = false;
        } else if (name.length === bestLength && best !== file) {
          tied = true;
        }
      }
    }
    if (best && !tied) return { kind: "match", file: best, exact: false };
    if (best) return { kind: "ambiguous" };
  }
  return { kind: "none" };
}

export type TurnDiffDecision<T extends ChangedFileLike> =
  | { kind: "match"; file: T }
  | { kind: "stop" }
  | { kind: "continue" };

/**
 * One turn's answer while searching newest first for the turn that changed a
 * file. Ambiguity stops the search: an older turn must not win by guessing.
 * A truncated file list can hide the real match, so only an exact match in it
 * is certain; anything else stops instead of offering an older turn.
 */
export function turnDiffDecision<T extends ChangedFileLike>(
  files: readonly T[],
  path: string,
  truncated = false,
): TurnDiffDecision<T> {
  const match = changedFileMatch(files, path);
  if (match.kind === "match" && (match.exact || !truncated))
    return { kind: "match", file: match.file };
  if (match.kind === "none" && !truncated) return { kind: "continue" };
  return { kind: "stop" };
}

export interface TurnDiffLike<T extends ChangedFileLike> {
  turnId: string;
  files: readonly T[];
  truncated?: boolean;
}

/** The latest turn that changed `path`, from turns ordered newest first. */
export function latestTurnDiff<T extends ChangedFileLike>(
  turns: readonly TurnDiffLike<T>[],
  path: string,
): { turnId: string; file: T } | null {
  for (const turn of turns) {
    const decision = turnDiffDecision(turn.files, path, turn.truncated);
    if (decision.kind === "match") return { turnId: turn.turnId, file: decision.file };
    if (decision.kind === "stop") return null;
  }
  return null;
}

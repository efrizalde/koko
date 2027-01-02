// Line-anchored review comments on a mobile diff (#105): tap a line in a
// file's patch, write a note, and queue it. The queue is local to this
// device session until "Send to composer" seeds one structured block per
// comment into the thread's draft; nothing sends on its own. A comment
// anchors by file, side, line range, and the exact quoted lines, so a
// refreshed patch can prove the anchor still names the same code, or mark
// the comment stale instead of guessing a new anchor. The block format
// matches the desktop queue, so the agent reads both the same way.
/** Which numbering the range uses: `new` for added/context lines, `old` for removed ones. */
export type DiffCommentSide = "new" | "old";
export type QuotedKind = "add" | "del" | "ctx";

export interface QuotedLine {
  kind: QuotedKind;
  text: string;
}

export interface DiffComment {
  id: string;
  path: string;
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
  /** The exact lines the comment was started on, with their diff kinds. */
  quoted: QuotedLine[];
  /** The range quoted more than the cap, so `quoted` holds only its first lines. */
  truncated?: boolean;
  text: string;
  /** The quoted lines no longer sit at this anchor in the current diff. */
  stale: boolean;
  /** The diff source the comment was anchored in; only that source revalidates it. */
  source: string;
}

export const MAX_DIFF_COMMENTS = 50;
/** A range longer than this quotes its first lines and says so in the block. */
export const MAX_QUOTED_LINES = 100;

export interface PatchLine {
  kind: QuotedKind | "hunk" | "header";
  /** The line as shown, marker included for add/del/ctx lines. */
  raw: string;
  /** The code text without its diff marker. */
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * One file's patch as numbered lines. Headers and hunk rows carry no
 * number and cannot be commented on; add lines number on the new side,
 * removed lines on the old side, context lines on both.
 */
export function parsePatchLines(patch: string): PatchLine[] {
  const lines: PatchLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const splitLine of patch.split("\n")) {
    // A CRLF file's lines carry a carriage return before the newline; it is
    // the line ending, not code, so it never reaches the row or the quote.
    const raw = splitLine.endsWith("\r") ? splitLine.slice(0, -1) : splitLine;
    const hunk = HUNK.exec(raw);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      lines.push({ kind: "hunk", raw, text: raw, oldNo: null, newNo: null });
      continue;
    }
    if (!inHunk || raw.startsWith("diff --git ")) {
      inHunk = false;
      if (raw) lines.push({ kind: "header", raw, text: raw, oldNo: null, newNo: null });
      continue;
    }
    if (raw.startsWith("\\")) {
      lines.push({ kind: "header", raw, text: raw, oldNo: null, newNo: null });
    } else if (raw.startsWith("+")) {
      lines.push({ kind: "add", raw, text: raw.slice(1), oldNo: null, newNo: newNo++ });
    } else if (raw.startsWith("-")) {
      lines.push({ kind: "del", raw, text: raw.slice(1), oldNo: oldNo++, newNo: null });
    } else {
      const text = raw.startsWith(" ") ? raw.slice(1) : raw;
      lines.push({ kind: "ctx", raw, text, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  // A trailing newline splits into one empty context line that is not code.
  const last = lines[lines.length - 1];
  if (last?.kind === "ctx" && last.raw === "") lines.pop();
  return lines;
}

/** Where a comment path lands when its patch renames the file, else null. */
export function renamedCommentPath(commentPath: string, patch: string): string | null {
  const from = /^rename from (.+)$/m.exec(patch)?.[1];
  const to = /^rename to (.+)$/m.exec(patch)?.[1];
  if (!from || !to) return null;
  if (commentPath === from) return to;
  // A group thread prefixes the repository on the comment path; the patch does not.
  if (commentPath.endsWith(`/${from}`)) return commentPath.slice(0, -from.length) + to;
  return null;
}

const lineNo = (line: PatchLine, side: DiffCommentSide) => (side === "new" ? line.newNo : line.oldNo);

/** The lines a range quotes on one side, in patch order. */
export function quoteRange(
  lines: readonly PatchLine[],
  side: DiffCommentSide,
  startLine: number,
  endLine: number,
  limit = MAX_QUOTED_LINES,
): QuotedLine[] {
  const [lo, hi] = startLine <= endLine ? [startLine, endLine] : [endLine, startLine];
  return lines
    .filter((line) => {
      const no = lineNo(line, side);
      return no != null && no >= lo && no <= hi;
    })
    .slice(0, limit)
    .map((line) => ({ kind: line.kind as QuotedKind, text: line.text }));
}

const sameQuote = (a: readonly QuotedLine[], b: readonly QuotedLine[]) =>
  a.length === b.length && a.every((line, i) => line.kind === b[i]!.kind && line.text === b[i]!.text);

/**
 * Re-anchor a comment against a refreshed patch. The anchor holds when the
 * same range still quotes the same lines. When the quoted block moved as
 * one piece to exactly one other range on the same side, the comment
 * follows its quoted lines. Anything else marks it stale rather than
 * re-pointing it at code the user never saw.
 */
export function reanchorComment(comment: DiffComment, patch: string): DiffComment {
  const renamedPath = renamedCommentPath(comment.path, patch);
  const base = renamedPath ? { ...comment, path: renamedPath } : comment;
  if (!base.quoted.length) return { ...base, stale: true };
  const lines = parsePatchLines(patch);
  if (sameQuote(quoteRange(lines, base.side, base.startLine, base.endLine), base.quoted))
    return base.stale ? { ...base, stale: false } : base;
  const numbered = lines.filter((line) => lineNo(line, base.side) != null);
  const matches: number[] = [];
  for (let i = 0; i + base.quoted.length <= numbered.length; i++) {
    const window = numbered.slice(i, i + base.quoted.length);
    const contiguous = window.every(
      (line, j) => j === 0 || lineNo(line, base.side) === lineNo(window[j - 1]!, base.side)! + 1,
    );
    if (contiguous && sameQuote(window.map((line) => ({ kind: line.kind as QuotedKind, text: line.text })), base.quoted)) matches.push(lineNo(window[0]!, base.side)!);
  }
  if (matches.length === 1) {
    const startLine = matches[0]!;
    return { ...base, startLine, endLine: startLine + (base.endLine - base.startLine), stale: false };
  }
  return base.stale && base === comment ? base : { ...base, stale: true };
}

/**
 * Recheck a turn comment against the thread patch, which is cumulative
 * since the thread started. Each run of added lines in the quote must
 * still appear in that patch as one contiguous block; when a run does
 * not, a later turn changed or removed those lines, so the comment goes
 * stale. Context lines in the quote prove nothing either way (hunk
 * context is trimmed in the cumulative patch), so they are skipped, and
 * a quote with no added lines, or a removed-lines quote, stays as it is
 * rather than going stale on a guess. This never un-stales or moves a
 * comment: the thread patch numbers lines as they are now, not as the
 * anchored turn numbered them.
 */
export function staleAgainstThreadPatch(comment: DiffComment, patch: string): DiffComment {
  if (comment.stale || comment.side !== "new") return comment;
  // A rename in the cumulative patch keeps the file, so the comment follows
  // it to the new path before the recheck. Without this the old path never
  // matches the patch, the quoted lines are never rechecked, and a changed
  // line under the new name stays fresh.
  const renamedPath = renamedCommentPath(comment.path, patch);
  const base = renamedPath ? { ...comment, path: renamedPath } : comment;
  const runs: string[][] = [];
  for (const [i, line] of base.quoted.entries()) {
    if (line.kind !== "add") continue;
    // A context line between added lines ends the run: the cumulative
    // patch may trim that context, so the runs need not stay joined there.
    if (i > 0 && base.quoted[i - 1]!.kind === "add") runs[runs.length - 1]!.push(line.text);
    else runs.push([line.text]);
  }
  if (!runs.length) return base;
  // The bar reads one file at a time, but a multi-file patch proves
  // nothing about this comment unless its own file is in there.
  const sections = patch.split(/(?=^diff --git )/m).filter((section) => section.trim());
  let own = patch;
  if (sections.length > 1) {
    const match = sections.find((section) => {
      const path = /^\+\+\+ b\/(.+)$/m.exec(section)?.[1] ?? /^rename to (.+)$/m.exec(section)?.[1];
      return path != null && (base.path === path || base.path.endsWith(`/${path}`));
    });
    if (!match) return base;
    own = match;
  }
  const lines = parsePatchLines(own).filter((line) => line.newNo != null);
  const present = (run: string[]) => {
    for (let i = 0; i + run.length <= lines.length; i++) {
      const window = lines.slice(i, i + run.length);
      const contiguous = window.every(
        (line, j) => j === 0 || line.newNo === window[j - 1]!.newNo! + 1,
      );
      if (contiguous && window.every((line, j) => line.text === run[j])) return true;
    }
    return false;
  };
  return runs.every(present) ? base : { ...base, stale: true };
}

/** `src/a.ts:3-5`, one line as `src/a.ts:3`; old-side ranges say so. */
export function diffCommentLabel(
  comment: Pick<DiffComment, "path" | "side" | "startLine" | "endLine">,
): string {
  const [lo, hi] =
    comment.startLine <= comment.endLine
      ? [comment.startLine, comment.endLine]
      : [comment.endLine, comment.startLine];
  const range = hi > lo ? `${lo}-${hi}` : `${lo}`;
  return `${comment.path}:${range}${comment.side === "old" ? " (removed lines)" : ""}`;
}

const marker = (kind: QuotedKind) => (kind === "add" ? "+" : kind === "del" ? "-" : " ");

/**
 * One comment as it lands in the composer: a header naming the file and
 * range, the quoted lines as a diff fence, an explicit stale note when
 * the code has moved on, then the user's words.
 */
export function serializeDiffComment(comment: DiffComment): string {
  const anchor =
    comment.endLine > comment.startLine
      ? `#L${comment.startLine}-L${comment.endLine}`
      : `#L${comment.startLine}`;
  const range =
    comment.endLine > comment.startLine
      ? `lines ${comment.startLine}-${comment.endLine}`
      : `line ${comment.startLine}`;
  const side = comment.side === "old" ? ", removed lines" : "";
  const quoted = comment.quoted.map((line) => `${marker(line.kind)}${line.text}`);
  const longestRun = Math.max(
    0,
    ...quoted.flatMap((line) => [...line.matchAll(/`+/g)].map((m) => m[0].length)),
  );
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const parts = [
    `Review comment on \`${comment.path}${anchor}\` (${range}${side}):`,
    `${fence}diff`,
    ...quoted,
    fence,
  ];
  if (comment.truncated)
    parts.push(`Quote truncated to the first ${MAX_QUOTED_LINES} lines of this range.`);
  if (comment.stale)
    parts.push(
      "This comment refers to code that has changed since it was written; check whether it still applies.",
    );
  if (comment.text.trim()) parts.push("", comment.text.trim());
  return parts.join("\n");
}

/** The whole queue as composer text, with the handoff rule last. */
export function serializeDiffComments(comments: readonly DiffComment[]): string {
  if (!comments.length) return "";
  return [
    ...comments.map(serializeDiffComment),
    "Address these review comments in code. Do not resolve or reply to the comments; I will resolve them.",
  ].join("\n\n");
}

// ---- the session queue, keyed by thread ----

const queues = new Map<string, DiffComment[]>();
const listeners = new Set<() => void>();
const EMPTY: DiffComment[] = [];

function publish(threadId: string, next: DiffComment[]) {
  if (next.length) queues.set(threadId, next);
  else queues.delete(threadId);
  listeners.forEach((fn) => fn());
}

export function diffCommentsFor(threadId: string): DiffComment[] {
  return queues.get(threadId) ?? EMPTY;
}

export function subscribeDiffComments(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Queue one comment. False when the thread queue is already full. */
export function queueDiffComment(threadId: string, comment: DiffComment): boolean {
  const held = diffCommentsFor(threadId);
  if (held.length >= MAX_DIFF_COMMENTS) return false;
  publish(threadId, [...held, comment]);
  return true;
}

export function updateDiffComment(threadId: string, id: string, text: string) {
  publish(
    threadId,
    diffCommentsFor(threadId).map((comment) =>
      comment.id === id ? { ...comment, text } : comment,
    ),
  );
}

export function removeDiffComment(threadId: string, id: string) {
  publish(
    threadId,
    diffCommentsFor(threadId).filter((comment) => comment.id !== id),
  );
}

export function clearDiffComments(threadId: string) {
  if (queues.has(threadId)) publish(threadId, []);
}

/** Revalidate one file's comments from one source against its refreshed patch. */
export function revalidateDiffComments(
  threadId: string,
  path: string,
  source: string,
  patch: string,
) {
  const held = diffCommentsFor(threadId);
  let changed = false;
  const next = held.map((comment) => {
    if (comment.source !== source) return comment;
    if (comment.path !== path && !renamedCommentPath(comment.path, patch)) return comment;
    const reanchored = reanchorComment(comment, patch);
    if (reanchored !== comment) changed = true;
    return reanchored;
  });
  if (changed) publish(threadId, next);
}

/**
 * Recheck one file's turn comments against the cumulative thread patch,
 * so a later turn that changed their quoted lines marks them stale.
 * Thread-source comments revalidate through `revalidateDiffComments`
 * instead and are left alone here.
 */
export function recheckDiffCommentsAgainstThread(threadId: string, path: string, patch: string) {
  const held = diffCommentsFor(threadId);
  let changed = false;
  const next = held.map((comment) => {
    // A renamed file rechecks under its new path, like revalidate.
    if ((comment.path !== path && renamedCommentPath(comment.path, patch) !== path) || !comment.source.startsWith("turn:")) return comment;
    const rechecked = staleAgainstThreadPatch(comment, patch);
    if (rechecked !== comment) changed = true;
    return rechecked;
  });
  if (changed) publish(threadId, next);
}

/** Mark every comment from one source stale, as after a revert discards it. */
export function staleDiffComments(threadId: string, source: string) {
  const held = diffCommentsFor(threadId);
  if (!held.some((comment) => comment.source === source && !comment.stale)) return;
  publish(
    threadId,
    held.map((comment) =>
      comment.source === source ? { ...comment, stale: true } : comment,
    ),
  );
}

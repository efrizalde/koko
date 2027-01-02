// The finished-turn notification body: the first meaningful line of the
// turn's last reply, Markdown stripped to plain text, cut at a sentence or
// word boundary to notification length. The daemon's `reply_preview`
// (crates/koko-store) applies the same extraction for thread-list previews;
// keep the two in step. A reply with no readable line (empty, code only,
// rules only) yields null and the generic "Finished working" stands.
//
// The quote is content: it travels only in the notification body, never the
// title, so OS preview-hiding covers it exactly as it covers other bodies.
// Well-known credential shapes are scrubbed before the text leaves the app.

import { exceedsGraphemes, graphemeCountUpTo, graphemePrefix } from "./text.ts";

/** Graphemes a notification quote keeps before it is cut. */
export const NOTIFICATION_QUOTE_CHARS = 140;

/** The generic done body, kept when a reply has no readable first line. */
export const DONE_GENERIC_BODY = "Finished working";

/**
 * The first meaningful line of a Markdown reply as plain text, cut to `cap`
 * graphemes at a sentence boundary when one falls in the second half, else
 * on a word with "…". Headings, quotes, list bullets and task boxes lose
 * their marks; fenced code, rules and table separators carry no line; a
 * table row reads as its cells. Null when nothing readable remains.
 */
export function firstLineQuote(markdown: string, cap: number = NOTIFICATION_QUOTE_CHARS): string | null {
  let fence: { mark: string; width: number } | null = null;
  for (const raw of markdown.split("\n")) {
    const trimmed = raw.trimStart();
    const indent = raw.length - trimmed.length;
    if (fence) {
      const run = runLength(trimmed, fence.mark);
      if (run >= fence.width && trimmed.slice(run).trim() === "") fence = null;
      continue;
    }
    if (indent <= 3) {
      for (const mark of ["`", "~"]) {
        const run = runLength(trimmed, mark);
        if (run >= 3) fence = { mark, width: run };
      }
      if (fence) continue;
    }
    const block = blockText(trimmed);
    if (block === null) continue;
    const line = inlineText(block).replace(/\s+/g, " ").trim();
    if (!line) continue;
    return truncateQuote(scrubSecrets(line), cap);
  }
  return null;
}

/** The done-notification body for a reply: its quoted first line, or the generic line. */
export function doneNotificationBody(replyText: string | null | undefined): string {
  if (!replyText) return DONE_GENERIC_BODY;
  return firstLineQuote(replyText) ?? DONE_GENERIC_BODY;
}

/**
 * `text` cut to at most `cap` graphemes: whole when it fits; else at the
 * last sentence end in the second half (no ellipsis, the sentence is
 * complete), else on the last word boundary with "…", never mid-grapheme.
 */
export function truncateQuote(text: string, cap: number): string {
  if (!exceedsGraphemes(text, cap)) return text;
  const head = graphemePrefix(text, cap);
  const sentence = lastSentenceEnd(head);
  if (sentence > 0 && graphemeCountUpTo(head.slice(0, sentence), cap) >= cap / 2) {
    return head.slice(0, sentence).trimEnd();
  }
  const space = head.lastIndexOf(" ");
  const cut = space > 0 && graphemeCountUpTo(head.slice(0, space), cap) >= cap / 2 ? head.slice(0, space) : head;
  return `${cut.replace(/[\s,;:—-]+$/u, "")}…`;
}

/** Index just after the last sentence-ending punctuation in `head`, or -1. */
function lastSentenceEnd(head: string): number {
  let best = -1;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i]!;
    if (ch !== "." && ch !== "!" && ch !== "?" && ch !== "…") continue;
    // A decimal or version number ("1.5", "v0.1.10") is not a sentence end.
    if (ch === "." && /\d/.test(head[i - 1] ?? "") && /\d/.test(head[i + 1] ?? "")) continue;
    const next = head[i + 1];
    if (next === undefined || next === " " || next === '"' || next === "'" || next === ")" || next === "]") best = i + 1;
  }
  return best;
}

function runLength(text: string, mark: string): number {
  let run = 0;
  while (text[run] === mark) run += 1;
  return run;
}

/** A line without its block markers, or null for a line with no text: rules, table separators, blanks. */
function blockText(line: string): string | null {
  let text = line;
  for (;;) {
    const before = text;
    text = text.trimStart();
    if (text.startsWith(">")) text = text.slice(1);
    if (before === text) break;
  }
  const compact = text.replace(/\s/g, "");
  if (!compact) return null;
  const rule = (mark: string) => compact.length >= 3 && [...compact].every((ch) => ch === mark);
  if (rule("-") || rule("*") || rule("_") || rule("=")) return null;
  if (compact.includes("-") && [...compact].every((ch) => ch === "|" || ch === "-" || ch === ":")) return null;
  const hashes = runLength(text, "#");
  if (hashes >= 1 && hashes <= 6 && (text[hashes] === undefined || text[hashes] === " " || text[hashes] === "\t")) {
    const rest = text.slice(hashes).replace(/[ \t]+$/, "");
    const closing = rest.length - rest.replace(/#+$/, "").length;
    const before = rest.slice(0, rest.length - closing);
    // Only a closing sequence goes: hashes set off by a space, as in
    // "## Done ##". A hash joined to the last word is part of it, as
    // in "# C#", and stays.
    text = closing > 0 && (before.trim() === "" || /[ \t]$/.test(before)) ? before : rest;
  }
  text = text.trimStart();
  const bullet = ["- ", "* ", "+ "].find((b) => text.startsWith(b));
  if (bullet) {
    text = text.slice(bullet.length);
  } else {
    const digits = text.match(/^\d+/)?.[0].length ?? 0;
    if (digits >= 1 && digits <= 9 && (text.startsWith(". ", digits) || text.startsWith(") ", digits))) {
      text = text.slice(digits + 2);
    }
  }
  text = text.trimStart();
  const task = ["[ ] ", "[x] ", "[X] "].find((t) => text.startsWith(t));
  if (task) text = text.slice(task.length);
  return text;
}

/** Inline Markdown to text: code spans keep content, links keep labels, emphasis marks go, pipes become spaces. */
function inlineText(line: string): string {
  let text = line.replace(/\|/g, " ");
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  text = text.replace(/\[\^[^\]]*\]/g, "");
  text = text.replace(/``([^`]+)``/g, "$1").replace(/`([^`]+)`/g, "$1");
  for (let pass = 0; pass < 3; pass++) {
    const next = text
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/\*([^*\n]+)\*/g, "$1")
      .replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, "$1$2");
    if (next === text) break;
    text = next;
  }
  text = text.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
  return text.replace(/<\/?[a-zA-Z][^>]*>/g, "");
}

/**
 * Well-known credential shapes replaced with "…" before a quote reaches an
 * OS notification: provider key prefixes and PEM headers. Deliberately
 * narrow (specific prefixes, long runs) so ordinary prose about tokens and
 * keys reads untouched.
 */
export function scrubSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "…")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g, "…");
}

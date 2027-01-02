// A thread row's reply preview: the plain-text start of the thread's latest
// agent reply, shown under the row subtitle so the list can be triaged
// without opening each thread. The daemon's `latest_reply_preview` wins when
// present (it arrives already stripped and cut); the transcript already on
// the device is the fallback, extracted here with the shared first-line rule
// (`notificationQuote`, the same rule done notifications quote). Previews
// are the person's own thread text: they stay on the device, out of
// notifications and logs.

import { firstLineQuote } from "../../../../packages/koko-client/src/notificationQuote.ts";

/** Characters a row preview keeps before it is cut on a word with "…". */
export const ROW_PREVIEW_CHARS = 240;
/** Characters the spoken (accessibility label) form keeps. */
export const ROW_PREVIEW_SPOKEN_CHARS = 100;

export type RowPreview = {
  /** The preview line, or null when the thread has no readable reply yet. */
  text: string | null;
  /** The preview cut for a screen reader, or null with `text`. */
  spoken: string | null;
  /** "#123" for one linked pull request, "3 PRs" for several, else null. */
  prFact: string | null;
  /** The pull-request fact as a screen reader should hear it. */
  prSpoken: string | null;
};

/** The block fields the preview reads; transcript blocks satisfy this shape. */
export type PreviewBlock = {
  kind: string;
  text?: string;
  complete?: boolean;
  origin?: { kind?: string } | null;
  link?: { owner: string; repo: string; number: number } | null;
};

/**
 * The latest completed main-agent reply's raw text in a transcript: subagent
 * prose, unfinished segments and tool-only turns are skipped, matching what
 * the daemon previews. Null when no reply has text.
 */
export function latestReplyText(blocks: readonly PreviewBlock[]): string | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    if (block.kind !== "assistant" || block.complete === false) continue;
    if (block.origin?.kind === "agent") continue;
    if (block.text?.trim()) return block.text;
  }
  return null;
}

/** The numbers of the pull requests this thread's turns linked, each once. */
export function linkedPrNumbers(blocks: readonly PreviewBlock[]): number[] {
  const seen = new Set<string>();
  const numbers: number[] = [];
  for (const block of blocks) {
    if (block.kind !== "pull_request" || !block.link) continue;
    const key = `${block.link.owner}/${block.link.repo}#${block.link.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    numbers.push(block.link.number);
  }
  return numbers;
}


/** The first `cap` grapheme clusters of `text` (UAX #29 via Intl.Segmenter; code points where unavailable). Local copy of the client helper's rule so this module stays import-free for its tests. */
function graphemeHead(text: string, cap: number): string {
  const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  let head = "";
  let taken = 0;
  if (segmenter) {
    for (const part of segmenter.segment(text)) {
      if (taken >= cap) break;
      head += part.segment;
      taken += 1;
    }
    return head;
  }
  for (const ch of text) {
    if (taken >= cap) break;
    head += ch;
    taken += 1;
  }
  return head;
}

/** Cut `text` to `cap` characters on a word boundary, ending with "…". */
export function cutAtWord(text: string, cap: number): string {
  // Grapheme-safe head (#73): a UTF-16 slice can split a surrogate pair or a
  // combining sequence at the cap, leaving a broken glyph before the "…".
  // The cap counts graphemes, so a preview that fits stays whole even when
  // its UTF-16 length runs past the cap, as emoji text does.
  const head = graphemeHead(text, cap);
  if (head === text) return text;
  // A cap that lands on a word boundary keeps that word: only a cap inside
  // a word backtracks to the whitespace before it.
  const next = text[head.length] ?? "";
  if (/\s$/.test(head) || /^[\s.,;:!?\u2026)\]}"'\u201d\u2019\u3002\u3001\uff01\uff1f\uff1a\uff1b\uff09\u3011\u300d\u300f]/.test(next))
    return `${head.trimEnd()}…`;
  const boundary = head.search(/\s+\S*$/);
  return `${(boundary > 0 ? head.slice(0, boundary) : head).trimEnd()}…`;
}

/**
 * The collapsed form of a long message, or null when it fits as it is.
 * A message is long when it runs past `cap` graphemes or past `maxLines`
 * lines, whichever cut hides less, so a short many-line message keeps its
 * first lines instead of gaining an ellipsis after its whole text.
 */
export function collapsedText(text: string, cap: number, maxLines: number): string | null {
  const body = text.replace(/\n+$/, "");
  const byChars = cutAtWord(body, cap);
  const lines = body.split("\n");
  const byLines = lines.length > maxLines ? `${lines.slice(0, maxLines).join("\n").trimEnd()}…` : null;
  if (byChars === body) return byLines;
  if (byLines === null) return byChars;
  return byLines.length < byChars.length ? byLines : byChars;
}

/**
 * Markdown to one paragraph of plain text, with simple rules: fenced code
 * dropped (a reply that is only code reads "Code"), heading, quote, list and
 * emphasis marks removed, links keep their label, inline code keeps its
 * text, table separators and rules dropped, whitespace collapsed. Empty
 * when nothing readable is left.
 */
export function stripMarkdown(markdown: string): string {
  const lines: string[] = [];
  let fence: string | null = null;
  let hadCode = false;
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    const fenceMark = line.startsWith("```") ? "```" : line.startsWith("~~~") ? "~~~" : null;
    if (fence) {
      if (fenceMark === fence) fence = null;
      continue;
    }
    if (fenceMark) {
      fence = fenceMark;
      hadCode = true;
      continue;
    }
    if (!line) continue;
    if (/^(-{3,}|\*{3,}|_{3,}|={3,})$/.test(line.replace(/\s/g, ""))) continue;
    if (/^\|?[\s:|-]+\|?$/.test(line) && line.includes("-") && line.includes("|")) continue;
    lines.push(inlineText(blockText(line)));
  }
  const text = lines.join(" ").replace(/\s+/g, " ").trim();
  return text || (hadCode ? "Code" : "");
}

/** A line without its block markers: quotes, headings, list bullets, task boxes. */
function blockText(line: string): string {
  let text = line;
  while (text.startsWith(">")) text = text.slice(1).trimStart();
  text = text.replace(/^#{1,6}\s+/, "").replace(/\s+#{1,6}$/, "");
  text = text.replace(/^[-*+]\s+/, "").replace(/^\d{1,9}[.)]\s+/, "");
  text = text.replace(/^\[[ xX]\]\s+/, "");
  return text;
}

/** A line's inline marks removed: links keep labels, code and emphasis keep text. */
function inlineText(line: string): string {
  let text = line.replace(/\|/g, " ");
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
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
  return text.replace(/<\/?[a-zA-Z][^>]*>/g, "");
}

/**
 * The row preview from its sources, in order: the daemon's preview as-is,
 * else the on-device reply stripped and cut, else no preview line.
 */
export function rowPreview({
  daemonPreview,
  fallbackReply,
  prNumbers,
}: {
  daemonPreview?: string | null;
  fallbackReply?: string | null;
  prNumbers?: readonly number[];
}): RowPreview {
  const daemon = daemonPreview?.trim();
  let text: string | null = daemon || null;
  if (!text && fallbackReply) {
    text = firstLineQuote(fallbackReply, ROW_PREVIEW_CHARS);
  }
  const numbers = prNumbers ?? [];
  return {
    text,
    spoken: text ? cutAtWord(text, ROW_PREVIEW_SPOKEN_CHARS) : null,
    prFact: numbers.length === 1 ? `#${numbers[0]}` : numbers.length > 1 ? `${numbers.length} PRs` : null,
    prSpoken:
      numbers.length === 1
        ? `Pull request ${numbers[0]}`
        : numbers.length > 1
          ? `${numbers.length} pull requests`
          : null,
  };
}

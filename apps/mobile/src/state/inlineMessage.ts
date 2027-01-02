import {
  COMPOSER_TRIGGER_AFTER,
  COMPOSER_TRIGGER_BEFORE,
  createComposerMentionReference,
  createComposerPullReference,
  fencedCodeRanges,
  partToken,
  pullReferenceIdentity,
  type ComposerMentionReference,
  type ComposerPullReference,
} from "../../../../packages/koko-client/src/composerTokens.ts";
import {
  formatThreadReference,
  type ComposerThreadReference,
} from "../../../../packages/koko-client/src/threadReferences.ts";
import {
  parseComposerChip,
  parseKokoMention,
} from "../../../../packages/koko-client/src/userInput.ts";
import type { ContentPart, SkillInfo } from "./protocol";

export function isInlinePart(part: ContentPart) {
  return (
    part.type === "text" ||
    (part.type !== "thread_reference" && partToken(part) !== null)
  );
}

/** Text and mentions share a native text paragraph; files keep their own tiles. */
export function groupInlineParts(
  entries: { part: ContentPart; index: number }[],
) {
  const groups: { inline: boolean; entries: typeof entries }[] = [];
  for (const entry of entries) {
    const inline = isInlinePart(entry.part);
    const last = groups.at(-1);
    if (inline && last?.inline) last.entries.push(entry);
    else groups.push({ inline, entries: [entry] });
  }
  return groups;
}

/**
 * What a token points at, for its leading glyph. Tokens read as a glyph plus
 * accent text with no tinted block, matching the desktop language; the kind
 * is what tells a photo mention from a skill mention at a glance.
 */
export type InlineTokenKind =
  | "skill"
  | "plugin"
  | "computer"
  | "browser"
  | "pal"
  | "thread"
  | "note"
  | "task"
  | "project"
  | "folder"
  | "model"
  | "pull"
  | "file"
  | "photo"
  | "document"
  | "audio"
  | "secret"
  | "anchor";

/** One run of a sent message: plain text, or a token with its kind and label. */
export interface InlineRun {
  /** The literal text, marker included, so copy keeps the token as sent. */
  text: string;
  highlighted: boolean;
  kind?: InlineTokenKind;
  /** The text after the glyph: the token without its `@`/`$` marker or quotes. */
  label?: string;
}

/** The glyph kind for a part, or null when the part is not a token. */
export function partTokenKind(part: ContentPart): InlineTokenKind | null {
  switch (part.type) {
    case "skill":
      return "skill";
    case "file_mention":
      return "file";
    case "thread_reference":
      return "thread";
    case "pull_request_reference":
      return "pull";
    case "attachment":
      return part.media_type.startsWith("image/")
        ? "photo"
        : part.media_type.startsWith("audio/")
          ? "audio"
          : "document";
    case "image":
    case "media":
      return "photo";
    case "audio":
      return "audio";
    case "mention":
      return (
        parseKokoMention(part.path)?.kind ??
        parseComposerChip(part.path)?.kind ??
        "plugin"
      );
    default:
      return null;
  }
}

/** The label a token shows after its glyph: `@"Title"` reads `Title`, `#42` stays `#42`. */
export function partTokenLabel(
  part: ContentPart,
  token: string,
  palNames?: ReadonlyMap<string, string>,
): string {
  if (part.type === "pull_request_reference") return token;
  if (part.type === "mention") {
    const parsed = parseKokoMention(part.path);
    if (parsed?.kind === "pal") {
      const live = palNames?.get(parsed.id)?.trim();
      if (live) return live;
    }
    return part.display_name ?? part.name;
  }
  if (part.type === "thread_reference") {
    const body = token.slice(1);
    if (body.startsWith('"')) {
      try {
        return JSON.parse(body) as string;
      } catch {
        return body.replace(/^"|"$/g, "");
      }
    }
    return body;
  }
  return token.slice(1);
}

// The shared composer boundaries, so a label hugged by full-width
// punctuation or a full-width bracket reads as a token here too.
const ATTACHMENT_LABEL = new RegExp(
  String.raw`(^|[\s${COMPOSER_TRIGGER_BEFORE}"'“‘])(@(image|file|audio|pasted)\d+)(?=[\s,.;:!?${COMPOSER_TRIGGER_AFTER}"'”’]|$)`,
  "g",
);
const ATTACHMENT_KINDS = {
  image: "photo",
  file: "document",
  audio: "audio",
  pasted: "document",
} as const;

/**
 * Split plain text around `@image1`-style attachment labels. A label is a
 * token only when the message actually carries attachments; the same words
 * in a message without any stay plain text.
 */
function attachmentLabelRuns(text: string, carried: boolean): InlineRun[] {
  if (!carried) return [{ text, highlighted: false }];
  const runs: InlineRun[] = [];
  const fences = fencedCodeRanges(text);
  let last = 0;
  for (const match of text.matchAll(ATTACHMENT_LABEL)) {
    const start = match.index + match[1]!.length;
    // A label inside a fenced code block is sample text, not a mention.
    const tokenEnd = start + match[2]!.length;
    if (fences.some((range) => start < range.end && tokenEnd > range.start)) continue;
    if (start > last)
      runs.push({ text: text.slice(last, start), highlighted: false });
    const token = match[2]!;
    runs.push({
      text: token,
      highlighted: true,
      kind: ATTACHMENT_KINDS[match[3] as keyof typeof ATTACHMENT_KINDS],
      label: token.slice(1),
    });
    last = start + token.length;
  }
  if (last < text.length)
    runs.push({ text: text.slice(last), highlighted: false });
  return runs.length ? runs : [{ text, highlighted: false }];
}

/**
 * The runs a sent message draws. `carried` is the whole message's parts, so
 * an `@image1` in the text becomes a token only when an attachment rides
 * along; without it the label stays plain text.
 */
export function inlineTextRuns(
  parts: readonly ContentPart[],
  carried: readonly ContentPart[] = parts,
  palNames?: ReadonlyMap<string, string>,
) {
  const hasAttachments = carried.some(
    (part) =>
      part.type === "attachment" ||
      part.type === "image" ||
      part.type === "media" ||
      part.type === "audio",
  );
  const runs: InlineRun[] = [];
  for (const part of parts) {
    const token = partToken(part);
    const text = part.type === "text" ? part.text : token;
    if (!text) continue;
    const previous = runs.at(-1);
    // Older clients appended context parts without surrounding text spaces.
    if (
      previous &&
      (previous.highlighted || token !== null) &&
      !/\s$/.test(previous.text) &&
      !/^[\s,.;:!?)}\]]/.test(text) &&
      !/[({\[]$/.test(previous.text)
    )
      runs.push({ text: " ", highlighted: false });
    if (token !== null) {
      const kind = partTokenKind(part);
      runs.push({
        text,
        highlighted: true,
        ...(kind ? { kind, label: partTokenLabel(part, token, palNames) } : {}),
      });
    } else runs.push(...attachmentLabelRuns(text, hasAttachments));
  }
  return runs;
}

/** The token a picked part inserts, disambiguated against the parts already selected. */
export function pickedToken(part: ContentPart, selected: readonly ContentPart[]): string | null {
  const sources = inlineTokenSources(selected);
  if (part.type === "thread_reference") return threadToken(part, sources.threads);
  if (part.type === "pull_request_reference")
    return createComposerPullReference(part, sources.pulls).token;
  if (part.type === "mention" && parseKokoMention(part.path))
    return createComposerMentionReference(part, sources.mentionRefs, sources.threads.map((r) => r.token)).token;
  return partToken(part);
}

function threadToken(
  part: Extract<ContentPart, { type: "thread_reference" }>,
  existing: readonly ComposerThreadReference[],
): string {
  const previous = existing.find((r) => r.part.thread_id === part.thread_id);
  if (previous) return previous.token;
  const used = new Set(existing.map((r) => r.token));
  let token = formatThreadReference(part);
  let index = 2;
  while (used.has(token)) token = formatThreadReference({ title: `${part.title} (${index++})` });
  return token;
}

/** Whether two picked parts name the same reference (one registration each). */
export function sameReference(a: ContentPart, b: ContentPart): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "thread_reference" && b.type === "thread_reference") return a.thread_id === b.thread_id;
  if (a.type === "pull_request_reference" && b.type === "pull_request_reference")
    return pullReferenceIdentity(a) === pullReferenceIdentity(b);
  if (a.type === "mention" && b.type === "mention") return a.path === b.path;
  if (a.type === "file_mention" && b.type === "file_mention") return a.path === b.path;
  if (a.type === "skill" && b.type === "skill") return a.path === b.path;
  return false;
}

/** Keep selected native identities available after the suggestion sheet closes. */
export function inlineTokenSources(parts: readonly ContentPart[]) {
  const mentions = new Set<string>();
  const skills: SkillInfo[] = [];
  const threads: ComposerThreadReference[] = [];
  const mentionRefs: ComposerMentionReference[] = [];
  const pulls: ComposerPullReference[] = [];
  for (const part of parts) {
    if (part.type === "file_mention") mentions.add(part.path);
    else if (part.type === "thread_reference") {
      if (!threads.some((r) => r.part.thread_id === part.thread_id))
        threads.push({ token: threadToken(part, threads), part });
    } else if (part.type === "pull_request_reference") {
      if (!pulls.some((r) => pullReferenceIdentity(r.part) === pullReferenceIdentity(part)))
        pulls.push(createComposerPullReference(part, pulls));
    } else if (part.type === "mention" && parseKokoMention(part.path)) {
      if (!mentionRefs.some((r) => r.part.path === part.path))
        mentionRefs.push(createComposerMentionReference(part, mentionRefs, threads.map((r) => r.token)));
    } else if (part.type === "skill" || part.type === "mention")
      skills.push({
        name: part.name,
        path: part.path,
        enabled: true,
        scope: part.type === "mention" ? "plugin" : "other",
        ...(part.type === "mention" ? { display_name: part.display_name } : {}),
      });
  }
  return { mentions, skills, threads, mentionRefs, pulls };
}

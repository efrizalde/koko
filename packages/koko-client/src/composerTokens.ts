import type { ContentPart, PullRequestReferencePart, SkillInfo, ThreadPalMention } from "./types.ts"
import { formatThreadReference, type ComposerThreadReference } from "./threadReferences.ts"
import { parseKokoMention, type MentionPart } from "./userInput.ts"

/** A composer attachment addressable inline as `@image1` or `@file1`. */
export interface AttachmentReference {
  token: string
  part: Extract<ContentPart, { type: "attachment" }>
}

export interface StructuredToken {
  start: number
  end: number
  part: ContentPart
}

/** A run of the composer text: plain characters, or a recognised token with its wire part. */
export type StructuredSegment = { kind: "text"; text: string } | { kind: "token"; text: string; part: ContentPart }

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * A fenced code block in composer text: from the start of its opening fence
 * line to the end of its closing fence line (or the end of the input when
 * the fence never closes). Tokens inside stay literal code, in the painting
 * and in the sent parts alike, so a pasted sample that mentions a path or a
 * skill never becomes context the user did not pick.
 */
export interface FencedCodeRange {
  start: number
  end: number
  closed: boolean
  /** The opening fence run (``` or ~~~, possibly longer), for closing an unclosed block. */
  marker: string
}

// A fence line, CommonMark style: up to three leading spaces, then a run of
// three or more backticks or tildes and an info string. A list item or quote
// may carry the fence (`- ``` `, `> ``` `), so those prefixes may lead it.
const FENCE_LINE = /^ {0,3}(?:(?:> ?|[-*+] |\d{1,9}[.)] ) {0,3})*(`{3,}|~{3,})(.*)$/

/** Every fenced code block in `value`, in order. An unclosed fence runs to the end of the input. */
export function fencedCodeRanges(value: string): FencedCodeRange[] {
  if (!value.includes("```") && !value.includes("~~~")) return []
  const ranges: FencedCodeRange[] = []
  let open: { start: number; marker: string } | null = null
  let at = 0
  while (at <= value.length) {
    const newline = value.indexOf("\n", at)
    const lineEnd = newline === -1 ? value.length : newline
    const line = value.slice(at, lineEnd).replace(/\r$/, "")
    const match = FENCE_LINE.exec(line)
    if (match) {
      const marker = match[1]!
      const info = match[2]!
      if (open) {
        // A closing fence carries no info string and is at least as long as its opener.
        if (marker[0] === open.marker[0] && marker.length >= open.marker.length && !info.trim()) {
          ranges.push({ start: open.start, end: at + line.length, closed: true, marker: open.marker })
          open = null
        }
      } else if (marker[0] === "~" || !info.includes("`")) {
        // A backtick fence's info string cannot itself contain a backtick; that line is inline code.
        open = { start: at, marker }
      }
    }
    if (newline === -1) break
    at = newline + 1
  }
  if (open) ranges.push({ start: open.start, end: value.length, closed: false, marker: open.marker })
  return ranges
}

/** Whether `[start, end)` overlaps a fenced code block in `value` (a caret is the empty range). */
export function insideFencedCode(value: string, start: number, end = start): boolean {
  return fencedCodeRanges(value).some((range) => start < range.end && end > range.start)
}

export interface ChipInsertionEdit {
  start: number
  end: number
  replacement: string
}

/**
 * The edit that inserts a picked chip `insertion` (replacing the trigger or
 * selection `[start, end)`) outside a fenced code block, or null when the
 * caret is not in or directly after one and the ordinary in-place edit
 * stands. Inside a closed block the token lands on a new line after the
 * closing fence; a trigger typed on the closing fence's own line would turn
 * that line into an info string, so it moves too. An unclosed block is
 * closed first, so the token is prose again. The fence text between the
 * trigger and the insertion point rides along verbatim, so the whole move
 * is one undoable edit and the caret ends after the chip.
 */
export function chipInsertionEdit(value: string, start: number, end: number, insertion: string): ChipInsertionEdit | null {
  if (!insertion) return null
  const ranges = fencedCodeRanges(value)
  // A trigger typed after a closing fence on its own line (` ``` @qu `) has already turned that line into
  // fence content, so the block reads unclosed; the pick restores the closing fence and lands after it.
  const lineStart = value.lastIndexOf("\n", start - 1) + 1
  const wouldClose = /^ {0,3}(?:(?:> ?|[-*+] |\d{1,9}[.)] ) {0,3})*(`{3,}|~{3,})[ \t]+$/.exec(value.slice(lineStart, start))
  if (wouldClose) {
    const marker = wouldClose[1]!
    const open = ranges.find((range) => !range.closed && range.start < lineStart && range.marker[0] === marker[0] && marker.length >= range.marker.length)
    if (open) return { start: lineStart + wouldClose[0].indexOf(marker) + marker.length, end, replacement: `\n${insertion}` }
  }
  for (const range of ranges) {
    if (start >= range.start && start <= range.end && (end < range.end || start === end || !range.closed)) {
      if (!range.closed) {
        const body = value.slice(end)
        const separated = body ? body.endsWith("\n") : start === 0 || value[start - 1] === "\n"
        return { start, end: value.length, replacement: `${body}${separated ? "" : "\n"}${range.marker}\n${insertion}` }
      }
      if (start === range.end && end === range.end) return { start, end, replacement: `\n${insertion}` }
      return { start, end: range.end, replacement: `${value.slice(end, range.end)}\n${insertion}` }
    }
  }
  return null
}

/** Full-width and CJK sentence punctuation: the sentence glue where no space follows. */
export const FULLWIDTH_PUNCTUATION = "，。．、；：？！｡､"
/** Opening brackets, ASCII and full-width/CJK alike. */
const OPENING_BRACKETS = "([{（［｛【「『《〈〔〖〘〚｟"
/** Closing brackets, ASCII and full-width/CJK alike. Regex character class contents. */
const CLOSING_BRACKETS = String.raw`)\]}）］｝】」』》〉〕〗〙〛｠`
/**
 * What a `$`, `@` or `#` trigger may directly follow besides whitespace:
 * full-width punctuation or an opening bracket, so the pickers open
 * mid-sentence for writers who put no space after punctuation. Shared by
 * desktop and mobile so the two cannot drift; the letter-led query rule
 * still keeps prices closed, and a sigil mid-word (an email, a colour, a
 * URL fragment) still never opens a picker.
 */
export const COMPOSER_TRIGGER_BEFORE = `${FULLWIDTH_PUNCTUATION}${OPENING_BRACKETS}`
/**
 * Closing punctuation and brackets a completed chip may sit directly before.
 * Regex character class contents. Completing there inserts no space, so the
 * chip hugs the punctuation instead of leaving a stray gap before it.
 */
export const COMPOSER_TRIGGER_AFTER = `${FULLWIDTH_PUNCTUATION}${CLOSING_BRACKETS}`
/** What may stand before a token: the start, whitespace, full-width punctuation, an opening bracket or a quote. Capture group 1 is that prefix. */
const TOKEN_BEFORE = String.raw`(^|[\s${COMPOSER_TRIGGER_BEFORE}"'“‘])`
/** What may end a token: whitespace, sentence punctuation, a closing bracket or a closing quote. */
const TOKEN_AFTER = String.raw`(?=[\s,.;:!?${FULLWIDTH_PUNCTUATION}${CLOSING_BRACKETS}"'”’]|$)`

/**
 * A picked mention that is not in the skill catalog (a Koko note or task),
 * shown in the composer as `@"Title"` and sent as its `mention` part.
 */
export interface ComposerMentionReference {
  token: string
  part: MentionPart
}

/** `@"Fix login"`: display text only; the part carries the path on the wire. */
export function formatMentionReference(part: Pick<MentionPart, "name" | "display_name">): string {
  const label = (part.display_name ?? part.name).replace(/\s+/g, " ").trim() || "Untitled"
  return `@${JSON.stringify(label)}`
}

/**
 * Reuse the token of an earlier pick of the same path, and never reuse a token
 * that already stands for something else (`taken` holds the thread tokens too).
 */
export function createComposerMentionReference(part: MentionPart, existing: readonly ComposerMentionReference[], taken: Iterable<string> = []): ComposerMentionReference {
  const previous = existing.find((reference) => reference.part.path === part.path)
  if (previous) return previous
  const used = new Set([...existing.map((reference) => reference.token), ...taken])
  const label = (part.display_name ?? part.name).replace(/\s+/g, " ").trim() || "Untitled"
  let token = formatMentionReference(part)
  let index = 2
  while (used.has(token)) token = formatMentionReference({ name: `${label} (${index++})` })
  return { token, part }
}

/**
 * A picked pull request, shown in the composer as `#123` and sent as its
 * `pull_request_reference` part. A second repository's `#123` in the same
 * draft reads `#123 · repo`, so a token never silently retargets.
 */
export interface ComposerPullReference {
  token: string
  part: PullRequestReferencePart
}

/** `#123`: display text only; the part carries owner, repository and number on the wire. */
export function formatPullReference(part: Pick<PullRequestReferencePart, "number">, repoName?: string): string {
  const repo = repoName?.replace(/\s+/g, " ").trim()
  return repo ? `#${part.number} · ${repo}` : `#${part.number}`
}

export function pullReferenceIdentity(part: Pick<PullRequestReferencePart, "owner" | "repo" | "number">): string {
  return `${part.owner}/${part.repo}#${part.number}`
}

/** The wire part for a listed pull request. Owner and repository come from its URL; a URL that does not parse keeps the repository the list named. */
export function pullReferencePart(pr: { number: number; title: string; url: string; repo?: string }, projectId?: string): PullRequestReferencePart {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(pr.url)
    ?? /^https:\/\/([\w.:-]+(?:\/[\w.-]+)+)\/([\w.-]+)\/(?:-\/merge_requests|pull-requests)\/\d+/.exec(pr.url)
  return {
    type: "pull_request_reference",
    owner: match?.[1] ?? "",
    repo: match?.[2] ?? pr.repo ?? "",
    number: pr.number,
    url: pr.url,
    title: pr.title.replace(/\s+/g, " ").trim() || `Pull request #${pr.number}`,
    ...(projectId ? { project_id: projectId } : {}),
    ...(pr.repo ? { repo_path: pr.repo } : {}),
  }
}

/** Reuse the token of an earlier pick of the same pull request; qualify a number another repository already uses. */
export function createComposerPullReference(part: PullRequestReferencePart, existing: readonly ComposerPullReference[], taken: Iterable<string> = []): ComposerPullReference {
  const previous = existing.find((reference) => pullReferenceIdentity(reference.part) === pullReferenceIdentity(part))
  if (previous) return previous
  const used = new Set([...existing.map((reference) => reference.token), ...taken])
  let token = formatPullReference(part)
  if (used.has(token)) token = formatPullReference(part, part.repo)
  let index = 2
  while (used.has(token)) token = formatPullReference(part, `${part.repo} (${index++})`)
  return { token, part }
}

/** Plugins answer to their display name ("@Computer Use") and their slug ("@computer-use"). */
export function pluginMentionNames(item: SkillInfo): string[] {
  return [...new Set([item.display_name?.trim() ?? "", item.name.trim()].filter(Boolean))]
}

/**
 * Turn picker-backed text tokens into wire-level parts without mistaking
 * ordinary shell variables for skills. Skill names come from the provider
 * catalog and may contain spaces, punctuation, or plugin namespaces.
 * Catalog entries scoped `plugin` are `@` mentions; everything else is a `$` skill.
 */
export function buildStructuredTextParts(text: string, mentionedPaths: ReadonlySet<string>, skillItems: readonly SkillInfo[], threadReferences: readonly ComposerThreadReference[] = [], attachmentReferences: readonly AttachmentReference[] = [], mentionReferences: readonly ComposerMentionReference[] = [], pullReferences: readonly ComposerPullReference[] = []): ContentPart[] {
  const value = text.trim()
  if (!value) return []
  const parts: ContentPart[] = []
  const pushText = (text: string) => {
    const previous = parts.at(-1)
    if (previous?.type === "text") parts[parts.length - 1] = { type: "text", text: previous.text + text }
    else parts.push({ type: "text", text })
  }
  // An attachment rides directly after its first `@image1`, so the agent sees
  // the file where the prompt refers to it. Later mentions stay plain text.
  const placed = new Set<string>()
  for (const segment of structuredSegments(value, mentionedPaths, skillItems, threadReferences, attachmentReferences, mentionReferences, pullReferences)) {
    if (segment.kind === "token" && segment.part.type === "attachment") {
      pushText(segment.text)
      if (!placed.has(segment.part.asset_id)) parts.push(segment.part)
      placed.add(segment.part.asset_id)
    } else if (segment.kind === "token") parts.push(segment.part)
    else if (segment.text) pushText(segment.text)
  }
  if (parts.length === 0) parts.push({ type: "text", text: value })
  return parts
}

/**
 * Split text into plain runs and recognised tokens, in order, without trimming,
 * so the composer can paint the same tokens it will send exactly where they sit.
 */
export function structuredSegments(value: string, mentionedPaths: ReadonlySet<string>, skillItems: readonly SkillInfo[], threadReferences: readonly ComposerThreadReference[] = [], attachmentReferences: readonly AttachmentReference[] = [], mentionReferences: readonly ComposerMentionReference[] = [], pullReferences: readonly ComposerPullReference[] = []): StructuredSegment[] {
  const segments: StructuredSegment[] = []
  let last = 0
  for (const token of structuredTokens(value, mentionedPaths, skillItems, threadReferences, attachmentReferences, mentionReferences, pullReferences)) {
    if (token.start < last) continue
    const before = value.slice(last, token.start)
    if (before) segments.push({ kind: "text", text: before })
    segments.push({ kind: "token", text: value.slice(token.start, token.end), part: token.part })
    last = token.end
  }
  const rest = value.slice(last)
  if (rest || segments.length === 0) segments.push({ kind: "text", text: rest })
  return segments
}

/** Every recognised `@attachment`, `@thread`, `@note`/`@task`, `@file`, `@plugin`, `#pull-request` and `$skill` token in `value`, sorted by position. */
export function structuredTokens(value: string, mentionedPaths: ReadonlySet<string>, skillItems: readonly SkillInfo[], threadReferences: readonly ComposerThreadReference[] = [], attachmentReferences: readonly AttachmentReference[] = [], mentionReferences: readonly ComposerMentionReference[] = [], pullReferences: readonly ComposerPullReference[] = []): StructuredToken[] {
  const tokens: StructuredToken[] = []
  for (const reference of attachmentReferences) {
    const pattern = new RegExp(`${TOKEN_BEFORE}${escapeRegExp(reference.token)}${TOKEN_AFTER}`, "g")
    let match: RegExpExecArray | null
    while ((match = pattern.exec(value))) {
      const start = match.index + match[1]!.length
      tokens.push({ start, end: start + reference.token.length, part: reference.part })
    }
  }
  // A token two different picks share is ambiguous, so it stays plain text.
  const references = new Map<string, { identity: string; part: ContentPart } | null>()
  const addReference = (token: string, identity: string, part: ContentPart) => {
    if (!token || !identity) return
    const previous = references.get(token)
    references.set(token, previous === null || (previous && previous.identity !== identity) ? null : { identity, part })
  }
  for (const reference of threadReferences) addReference(reference.token, reference.part.thread_id ? `thread:${reference.part.thread_id}` : "", reference.part)
  for (const reference of mentionReferences) addReference(reference.token, reference.part.path ? `mention:${reference.part.path}` : "", reference.part)
  for (const reference of pullReferences) addReference(reference.token, `pull:${pullReferenceIdentity(reference.part)}`, reference.part)
  for (const [token, reference] of references) {
    if (!reference) continue
    const pattern = new RegExp(`${TOKEN_BEFORE}${escapeRegExp(token)}${TOKEN_AFTER}`, "g")
    let match: RegExpExecArray | null
    while ((match = pattern.exec(value))) {
      const start = match.index + match[1]!.length
      tokens.push({ start, end: start + token.length, part: reference.part })
    }
  }
  for (const path of [...mentionedPaths].sort((a, b) => b.length - a.length)) {
    const pattern = new RegExp(`${TOKEN_BEFORE}@${escapeRegExp(path)}${TOKEN_AFTER}`, "g")
    let match: RegExpExecArray | null
    while ((match = pattern.exec(value))) {
      const start = match.index + match[1]!.length
      tokens.push({ start, end: start + path.length + 1, part: { type: "file_mention", path } })
    }
  }

  const skills = new Map<string, SkillInfo>()
  const plugins = new Map<string, SkillInfo>()
  for (const item of skillItems) {
    if (!item.enabled || !item.name.trim()) continue
    if (item.scope === "plugin") plugins.set(item.path, item)
    else skills.set(item.name.toLowerCase(), item)
  }
  const pluginNames = [...plugins.values()]
    .flatMap((item) => pluginMentionNames(item).map((alias) => ({ alias, item })))
    .sort((left, right) => right.alias.length - left.alias.length)
  for (const { alias, item } of pluginNames) {
    const pattern = new RegExp(`${TOKEN_BEFORE}@${escapeRegExp(alias)}${TOKEN_AFTER}`, "gi")
    let match: RegExpExecArray | null
    while ((match = pattern.exec(value))) {
      const start = match.index + match[1]!.length
      tokens.push({
        start,
        end: start + alias.length + 1,
        part: { type: "mention", name: item.name, path: item.path, ...(item.display_name ? { display_name: item.display_name } : {}) },
      })
    }
  }
  const orderedSkills = [...skills.values()].sort((left, right) => right.name.length - left.name.length)
  for (const item of orderedSkills) {
    const pattern = new RegExp(`${TOKEN_BEFORE}\\$${escapeRegExp(item.name)}${TOKEN_AFTER}`, "gi")
    let match: RegExpExecArray | null
    while ((match = pattern.exec(value))) {
      const start = match.index + match[1]!.length
      tokens.push({ start, end: start + item.name.length + 1, part: { type: "skill", name: item.name, path: item.path } })
    }
  }

  tokens.sort((left, right) => left.start - right.start || right.end - left.end)
  // Code is literal: a token inside a fenced block is sample text, not context.
  const fences = fencedCodeRanges(value)
  return fences.length ? tokens.filter((token) => !fences.some((range) => token.start < range.end && token.end > range.start)) : tokens
}

/** The literal text a structured part occupies in the message ("$skill", "@path"). */
export function partToken(part: ContentPart): string | null {
  switch (part.type) {
    case "thread_reference":
      return formatThreadReference(part)
    case "pull_request_reference":
      return formatPullReference(part)
    case "skill":
      return `$${part.name}`
    case "mention":
      return `@${part.display_name ?? part.name}`
    case "file_mention":
      return `@${part.path}`
    default:
      return null
  }
}

/**
 * Extract structured Pal mentions from content parts, deduplicated by `pal_id` in
 * first-appearance order. Plain text `@Name` is never extracted.
 */
export function extractPalMentions(parts: readonly ContentPart[] | null | undefined): ThreadPalMention[] {
  if (!Array.isArray(parts)) return []
  const seen = new Set<string>()
  const out: ThreadPalMention[] = []
  for (const part of parts) {
    if (part.type !== "mention") continue
    const parsed = parseKokoMention(part.path)
    if (parsed?.kind !== "pal" || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    const display_name = (part.display_name ?? part.name).trim() || "Pal"
    out.push({ pal_id: parsed.id, display_name })
  }
  return out
}

/**
 * The next free inline label for a new attachment: `image1`, `image2`, … for
 * images, `audio1`, … for recordings, and `file1`, … for everything else. A label stays fixed while its
 * attachment is in the draft, so removing one never renumbers the others.
 */
export function nextAttachmentLabel(mediaType: string, taken: Iterable<string>): string {
  const prefix = mediaType.startsWith("image/") ? "image" : mediaType.startsWith("audio/") ? "audio" : "file"
  return nextLabel(prefix, taken)
}

/** The next free inline label for pasted text: `pasted1`, `pasted2`, … */
export function nextPastedLabel(taken: Iterable<string>): string {
  return nextLabel("pasted", taken)
}

function nextLabel(prefix: string, taken: Iterable<string>): string {
  const used = new Set(taken)
  let index = 1
  while (used.has(`${prefix}${index}`)) index++
  return `${prefix}${index}`
}

/**
 * A skill typed as a slash command (`/review` rather than picked from the list): on send,
 * every word-bounded `/name` in the text that names an enabled skill becomes that skill's
 * part where it stood, and the token leaves the text. Unknown `/words`, paths and URLs
 * stay text. Plugins are `@` mentions, never slash commands.
 */
/** Whether `text` has a standalone `/name` token that could be a typed skill. Paths such as
 * `/src/app.ts` do not count, so sending them never waits on the skill catalog. */
export function hasTypedSlashCandidate(text: string): boolean {
  const fences = fencedCodeRanges(text)
  for (const match of text.matchAll(new RegExp(String.raw`${TOKEN_BEFORE}\/[A-Za-z0-9][\w.:-]*(?=[\s,;!?${FULLWIDTH_PUNCTUATION}${CLOSING_BRACKETS}"'”’]|[.:](?:\s|$)|$)`, "g"))) {
    const start = match.index + match[1]!.length
    if (!fences.some((range) => start < range.end && start + match[0].length - match[1]!.length > range.start)) return true
  }
  return false
}

export function convertTypedSlashSkills(parts: readonly ContentPart[], skillItems: readonly SkillInfo[]): ContentPart[] {
  const skills = new Map<string, SkillInfo>()
  for (const item of skillItems) {
    if (item.enabled && item.scope !== "plugin" && item.name.trim() && !/\s/.test(item.name)) skills.set(item.name.toLowerCase(), item)
  }
  if (!skills.size) return [...parts]
  const names = [...skills.values()].map((item) => item.name).sort((left, right) => right.length - left.length).map(escapeRegExp)
  const pattern = new RegExp(`${TOKEN_BEFORE}/(${names.join("|")})${TOKEN_AFTER}`, "gi")
  const out: ContentPart[] = []
  let converted = false
  const pushText = (value: string) => {
    if (!value) return
    const previous = out.at(-1)
    if (previous?.type === "text") out[out.length - 1] = { type: "text", text: previous.text + value }
    else out.push({ type: "text", text: value })
  }
  for (const part of parts) {
    if (part.type !== "text") {
      out.push(part)
      continue
    }
    let last = 0
    let match: RegExpExecArray | null
    pattern.lastIndex = 0
    const fences = fencedCodeRanges(part.text)
    while ((match = pattern.exec(part.text))) {
      const start = match.index + match[1]!.length
      const end = start + match[2]!.length + 1
      // A `/name` inside a fenced block is code, not a typed skill.
      if (fences.some((range) => start < range.end && end > range.start)) continue
      const skill = skills.get(match[2]!.toLowerCase())!
      // Spaces around the token stay, as they do around a picked `$skill`: the chip and the
      // words beside it read apart in the bubble and in the provider's copy.
      pushText(part.text.slice(last, start))
      out.push({ type: "skill", name: skill.name, path: skill.path })
      last = start + match[2]!.length + 1
      converted = true
    }
    pushText(part.text.slice(last))
  }
  return converted ? out : [...parts]
}

export interface SkillTrigger {
  start: number;
  query: string;
}
/** A `$` skill query is empty (the full list) or letter-led name characters; prices never qualify. */
export function isSkillTriggerQuery(query: string): boolean {
  return /^(?:[A-Za-z][A-Za-z0-9:_-]*)?$/.test(query);
}
const COMPOSER_TRIGGER_PREFIX = new RegExp(`[\\s${COMPOSER_TRIGGER_BEFORE}]`);
/** The `$` skill trigger ending at the caret, or null when the text is prose such as a price. */
export function skillTriggerAt(text: string, caret: number): SkillTrigger | null {
  const dollar = text.lastIndexOf("$", caret - 1);
  if (dollar < 0 || (dollar > 0 && !COMPOSER_TRIGGER_PREFIX.test(text[dollar - 1]!))) return null;
  const query = text.slice(dollar + 1, caret);
  if (!isSkillTriggerQuery(query)) return null;
  return { start: dollar, query };
}

// The composer's @ picker model: filter chips, typed `@note:` style prefixes and
// ranking for notes and tasks. Pure helpers, so ranking is testable without React.

import type { NoteId, NoteSummary, ProjectId, PullRequest, TaskItem } from "@/protocol"
import { COMPOSER_TRIGGER_BEFORE, FULLWIDTH_PUNCTUATION } from "../../../../../packages/koko-client/src/composerTokens.ts"

export type MentionKind = "pal" | "thread" | "note" | "task" | "file" | "folder" | "project" | "model" | "plugin"
export type MentionFilter = "all" | MentionKind

/** Chip order, which is also the order of the sections under All. */
export const MENTION_KINDS: readonly MentionKind[] = ["pal", "thread", "note", "task", "file", "folder", "project", "model", "plugin"]

export const MENTION_FILTER_LABEL: Record<MentionFilter, string> = {
  all: "All",
  pal: "Pals",
  thread: "Threads",
  note: "Notes",
  task: "Tasks",
  file: "Files",
  folder: "Folders",
  project: "Projects",
  model: "Models",
  plugin: "Plugins",
}

/** Results per kind under All; a chip shows its kind's full list. */
export const MENTION_ALL_PER_KIND = 3
export const MENTION_KIND_LIMIT = 20

const PREFIXES: Record<string, MentionKind> = {
  pal: "pal",
  pals: "pal",
  thread: "thread",
  threads: "thread",
  note: "note",
  notes: "note",
  task: "task",
  tasks: "task",
  file: "file",
  files: "file",
  folder: "folder",
  folders: "folder",
  project: "project",
  projects: "project",
  model: "model",
  models: "model",
  plugin: "plugin",
  plugins: "plugin",
}

/** `note:login` → the Notes chip searching "login". Anything else searches every kind. */
export function parseMentionQuery(query: string): { kind: MentionKind | null; prefixLength: number; term: string } {
  const match = /^([a-z]+):/i.exec(query)
  const kind = match ? PREFIXES[match[1]!.toLowerCase()] : undefined
  return kind ? { kind, prefixLength: match![0].length, term: query.slice(match![0].length).trim() } : { kind: null, prefixLength: 0, term: query.trim() }
}

/** A trigger sigil begins a token at the start, after whitespace, or after the shared punctuation and bracket boundary. */
const TRIGGER_BEFORE = new RegExp(`[\\s${COMPOSER_TRIGGER_BEFORE}]`)
/** Whitespace or full-width sentence punctuation inside the query closes the picker: the sentence has moved on. */
const QUERY_END = new RegExp(`[\\s${FULLWIDTH_PUNCTUATION}]`)

/** Words joined by single spaces, with one trailing space while the next word is typed. */
const SPACED_QUERY = new RegExp(`^[^\\s$@#${FULLWIDTH_PUNCTUATION}]+(?: [^\\s$@#${FULLWIDTH_PUNCTUATION}]+)* ?$`)

export interface MentionContinuation {
  /** Index of the `@` that opened the picker. */
  start: number
  /** End offset of the active mention query in `text`. */
  end: number
  /** Snapshot of `text` when `start` and `end` were recorded. */
  text: string
}

/**
 * Carry an open `@` picker's continuation forward across a single edit inside
 * its query or caret movement within `[start + 1, end]`. Moving the caret past
 * the query into existing words, editing outside the query, or touching the `@`
 * itself ends continuation so an old `@` never swallows later prose.
 */
export function advanceMentionContinuation(
  prev: MentionContinuation | null,
  text: string,
  caret: number,
): MentionContinuation | null {
  if (!prev) return null
  const at = Math.max(0, Math.min(caret, text.length))
  if (text === prev.text) return at > prev.start && at <= prev.end ? prev : null
  const minLen = Math.min(prev.text.length, text.length)
  let editStart = 0
  while (editStart < minLen && prev.text[editStart] === text[editStart]) editStart++
  let suffix = 0
  const maxSuffix = minLen - editStart
  while (suffix < maxSuffix && prev.text[prev.text.length - 1 - suffix] === text[text.length - 1 - suffix]) suffix++
  const oldEnd = prev.text.length - suffix
  if (editStart <= prev.start || oldEnd > prev.end) return null
  const end = prev.end + (text.length - prev.text.length)
  if (at <= prev.start || at > end) return null
  return { start: prev.start, end, text }
}

/**
 * The `@` token the caret is in, or null. `@` must begin a token (start of
 * text, after whitespace, or after full-width punctuation or an opening
 * bracket), so an email like `a@b.com` never opens the picker. Spaces stay
 * in the query only when `continuationStart` names this same `@`: the picker
 * was already open there and the user is still typing a multi-word name.
 * Without it, an old `@` in prose never reopens.
 */
export function mentionAtCaret(text: string, caret: number, continuationStart?: number | null): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf("@")
  if (at === -1) return null
  if (at > 0 && !TRIGGER_BEFORE.test(before[at - 1]!)) return null
  const query = before.slice(at + 1)
  if (!QUERY_END.test(query)) return { start: at, query }
  return continuationStart === at && SPACED_QUERY.test(query) ? { start: at, query } : null
}

/**
 * The `#` token the caret is in, or null. Like `@`, `#` must begin a token, so
 * a colour (`#fff`) typed mid-word or a URL fragment never opens the picker.
 * The query is digits (a number to match) or words (text to search).
 */
export function hashAtCaret(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const hash = before.lastIndexOf("#")
  if (hash === -1) return null
  if (hash > 0 && !TRIGGER_BEFORE.test(before[hash - 1]!)) return null
  const query = before.slice(hash + 1)
  if (QUERY_END.test(query)) return null
  return { start: hash, query }
}

/**
 * ←/→ switch the picker's chips only before a search term is typed (`@` or `@task:`);
 * once there is a term they move the caret like anywhere else.
 */
export function mentionArrowsSwitchChips(query: string): boolean {
  return parseMentionQuery(query).term === ""
}

/** Lower is better; null is no match. Exact, prefix, word start, substring, then in-order letters. */
export function fuzzyScore(value: string, query: string): number | null {
  const haystack = value.toLowerCase()
  const needle = query.trim().toLowerCase()
  if (!needle) return 0
  if (haystack === needle) return 0
  if (haystack.startsWith(needle)) return 1
  const included = haystack.indexOf(needle)
  // A later word start outranks an earlier substring. Score the separator's
  // offset as before, without building a regular expression per candidate.
  for (let hit = included; hit >= 0; hit = haystack.indexOf(needle, hit + 1)) {
    if (/[\s:_-]/.test(haystack[hit - 1]!)) return 2 + (hit - 1) / 100
  }
  if (included >= 0) return 4 + included / 100
  let at = 0
  for (const character of needle) {
    at = haystack.indexOf(character, at)
    if (at < 0) return null
    at += 1
  }
  return 10 + (haystack.length - needle.length) / 100
}

/** Below this a `fuzzyScore` is a real substring or word-start match; at or above it, only letters scattered in order. */
export const SCATTERED_SCORE = 10

/**
 * One score for a command or skill row: its best match over `names` (the name and display name, scattered letters allowed),
 * or over `details` (a description or hint) as a substring or word start only, a step lower, so letters strewn through a long
 * description never rank a row. Null is no match.
 */
export function rowScore(names: readonly string[], details: readonly string[], query: string): number | null {
  const scores = [
    ...names.map((value) => fuzzyScore(value, query)),
    // A detail match ranks a step below the same match on a name.
    ...details.map((value) => { const score = fuzzyScore(value, query); return score != null && score < SCATTERED_SCORE ? score + 1 : null }),
  ].filter((score): score is number => score != null)
  return scores.length ? Math.min(...scores) : null
}

const isEmptyThreadNote = (note: NoteSummary) => note.scope === "thread" && !note.preview.trim() && note.checklist.total === 0

/**
 * Notes for the picker. Without a query: pinned, then this chat's project, then
 * recent. With one: title matches first, then preview and body matches (the
 * daemon's `notes.search` snippets in `bodyHits`).
 */
export function rankMentionNotes(
  notes: readonly NoteSummary[],
  term: string,
  bodyHits: ReadonlyMap<NoteId, string> | null,
  projectId: ProjectId | null | undefined,
  limit = MENTION_KIND_LIMIT,
): { note: NoteSummary; snippet: string | null }[] {
  const needle = term.trim().toLowerCase()
  const scored: { note: NoteSummary; snippet: string | null; score: number }[] = []
  for (const note of notes) {
    if (note.deleted_at || isEmptyThreadNote(note)) continue
    const snippet = bodyHits?.get(note.id) ?? null
    let score: number | null
    if (!needle) score = note.pinned ? 0 : projectId && note.project_id === projectId ? 1 : 2
    else {
      score = fuzzyScore(note.title, needle)
      if (score !== null && score >= 10) score = null
      if (score === null && note.preview.toLowerCase().includes(needle)) score = 6
      if (score === null && snippet !== null) score = 7
    }
    if (score !== null) scored.push({ note, snippet, score })
  }
  return scored
    .sort((a, b) => a.score - b.score || b.note.updated_at.localeCompare(a.note.updated_at))
    .slice(0, limit)
    .map(({ note, snippet }) => ({ note, snippet }))
}

/**
 * Tasks for the picker. Open tasks lead; without a query, this chat's project
 * comes first. A key ("ADE-14", "14") matches exactly; titles match loosely.
 */
export function rankMentionTasks(
  tasks: readonly TaskItem[],
  term: string,
  projectId: ProjectId | null | undefined,
  keyMatches: (key: string, query: string) => boolean,
  limit = MENTION_KIND_LIMIT,
): TaskItem[] {
  const needle = term.trim()
  const scored: { task: TaskItem; score: number }[] = []
  for (const task of tasks) {
    const closed = task.status === "done" || task.status === "canceled"
    let score: number | null
    if (!needle) score = (projectId && task.project_id === projectId ? 0 : 1) + (closed ? 4 : 0)
    else if (keyMatches(task.key, needle) || task.key.toLowerCase() === needle.toLowerCase()) score = -1
    else {
      const title = fuzzyScore(task.title, needle)
      const key = fuzzyScore(task.key, needle)
      score = title === null ? (key !== null && key < 10 ? key : null) : key === null ? title : Math.min(title, key)
      if (score !== null) score += closed ? 20 : 0
    }
    if (score !== null) scored.push({ task, score })
  }
  return scored
    .sort((a, b) => a.score - b.score || b.task.updated_at.localeCompare(a.task.updated_at))
    .slice(0, limit)
    .map(({ task }) => task)
}

/**
 * Pull requests for the `#` picker. Linked ones (the thread's own, by number
 * key `owner/repo#n`) lead; then recent by update. Digits match by number
 * (exact, then prefix); words search title and author. Open pull requests
 * rank above closed ones at the same score.
 */
export function rankPullRequests(
  pulls: readonly PullRequest[],
  query: string,
  linked: ReadonlySet<string>,
  limit = MENTION_KIND_LIMIT,
): PullRequest[] {
  const needle = query.trim().toLowerCase()
  const digits = /^\d+$/.test(needle)
  const scored: { pr: PullRequest; score: number }[] = []
  for (const pr of pulls) {
    let score: number | null
    if (!needle) score = 0
    else if (digits) {
      const number = String(pr.number)
      score = number === needle ? 0 : number.startsWith(needle) ? 1 : null
    } else {
      score = rowScore([pr.title, `#${pr.number}`], [pr.author, pr.head], needle)
      if (score !== null && score >= SCATTERED_SCORE) score = null
    }
    if (score === null) continue
    if (pr.state !== "OPEN") score += 4
    scored.push({ pr, score })
  }
  const key = (pr: PullRequest) => {
    const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(pr.url)
    return match ? `${match[1]}/${match[2]}#${pr.number}` : `#${pr.number}`
  }
  return scored
    .sort((a, b) => Number(linked.has(key(b.pr))) - Number(linked.has(key(a.pr))) || a.score - b.score || b.pr.updated_at.localeCompare(a.pr.updated_at))
    .slice(0, limit)
    .map(({ pr }) => pr)
}

/** Projects for the picker: name matches first, then folder matches; the thread's own project is the caller's to exclude. */
export function rankMentionProjects<T extends { name: string; path: string }>(projects: readonly T[], term: string, limit = MENTION_KIND_LIMIT): T[] {
  const needle = term.trim()
  const scored: { project: T; score: number }[] = []
  for (const project of projects) {
    const score = needle ? rowScore([project.name], [project.path], needle) : 0
    if (score !== null && score < SCATTERED_SCORE + 1) scored.push({ project, score })
  }
  return scored.sort((a, b) => a.score - b.score || a.project.name.localeCompare(b.project.name)).slice(0, limit).map(({ project }) => project)
}

/** One model a picker can offer: its harness, instance, selector and display name. */
export interface MentionModel {
  kind: string
  instance: string
  model: string
  displayName: string
  providerLabel: string
  description?: string
  isDefault?: boolean
}

/**
 * Models for the picker, across every provider the machine offers. The
 * thread's own provider leads; a name that exists under several providers is
 * flagged ambiguous so its chip can carry the provider.
 */
export function rankMentionModels(
  models: readonly MentionModel[],
  term: string,
  ownKind: string | undefined,
  limit = MENTION_KIND_LIMIT,
): { model: MentionModel; ambiguous: boolean }[] {
  const counts = new Map<string, number>()
  for (const model of models) {
    const key = model.displayName.toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
    const idKey = model.model.toLowerCase()
    if (idKey !== key) counts.set(idKey, (counts.get(idKey) ?? 0) + 1)
  }
  const needle = term.trim()
  const scored: { model: MentionModel; score: number }[] = []
  for (const model of models) {
    const score = needle ? rowScore([model.displayName, model.model], [model.providerLabel, model.description ?? ""], needle) : 0
    if (score !== null && score < SCATTERED_SCORE + 1) scored.push({ model, score })
  }
  return scored
    .sort((a, b) => Number(b.model.kind === ownKind) - Number(a.model.kind === ownKind) || a.score - b.score || Number(b.model.isDefault ?? false) - Number(a.model.isDefault ?? false) || a.model.displayName.localeCompare(b.model.displayName))
    .slice(0, limit)
    .map(({ model }) => ({ model, ambiguous: (counts.get(model.displayName.toLowerCase()) ?? 0) > 1 || (counts.get(model.model.toLowerCase()) ?? 0) > 1 }))
}

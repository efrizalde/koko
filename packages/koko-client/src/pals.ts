// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Koko Pals (#248) as clients show them: which Pals the sidebar lists and in
// what order, the one mark a Pal row carries, the settings form a Pal edits
// (only changed fields are sent, and a version conflict rebases the form onto
// the newer copy instead of dropping edits), the create form's checks and
// preset fill, saved-memory grouping, and the memory receipts a reply shows
// from its `koko_memory` calls. Pure: no store, no transport.

import type {
  MemoryScope,
  MemoryType,
  ProjectMemoryDetails,
  ProjectMemoryKind,
  Pal,
  PalAttention,
  PalAvatar,
  PalCapabilities,
  PalId,
  PalPreset,
  PalStatus,
  PalsCreateParams,
  PalsUpdateParams,
  ThreadId,
} from "./types.ts"
import {
  FEATURE_THREAD_PAL_MENTIONS,
  PAL_DESCRIPTION_MAX_CHARS,
  PAL_MEMORY_TOOL,
  PAL_NAME_MAX_CHARS,
  PAL_SOUL_MAX_CHARS,
  PAL_SYSTEM_PROMPT_MAX_CHARS,
  PAL_USER_CONTEXT_MAX_CHARS,
} from "./types.ts"
import { findToolJson } from "./nativeToolResult.ts"
import { firstGrapheme } from "./text.ts"

// ---- the list ----

/** When a Pal was last active, for ordering: its last activity, else its last edit, else its creation. */
export function palActivityAt(pal: Pal): string {
  return pal.last_activity_at || pal.updated_at || pal.created_at || ""
}

const newestFirst = (a: Pal, b: Pal) => palActivityAt(b).localeCompare(palActivityAt(a)) || a.id.localeCompare(b.id)
const byName = (a: Pal, b: Pal) => a.profile.name.localeCompare(b.profile.name) || a.id.localeCompare(b.id)

export interface PalSections {
  /** Pinned Pals, drawn as tiles in the order they were made. */
  tiles: Pal[]
  /** Every other shown Pal, most recently active first. */
  rows: Pal[]
  /** Hidden Pals, by name: reachable from the section's options. */
  hidden: Pal[]
}

/** Split the Pals the daemon lists into the sidebar's tiles, rows and hidden list. A Pal being deleted is listed nowhere. */
export function palSections(pals: readonly Pal[]): PalSections {
  const live = pals.filter((pal) => pal.status !== "deleting")
  const shown = live.filter((pal) => !pal.hidden)
  return {
    tiles: shown.filter((pal) => pal.pinned).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)),
    rows: shown.filter((pal) => !pal.pinned).sort(newestFirst),
    hidden: live.filter((pal) => pal.hidden).sort(byName),
  }
}

/** Every thread that belongs to a Pal (its canonical conversation and side threads): kept out of the ordinary thread lists. */
export function palThreadIds(pals: readonly Pal[]): Set<ThreadId> {
  const ids = new Set<ThreadId>()
  for (const pal of pals) {
    if (pal.canonical_thread_id) ids.add(pal.canonical_thread_id)
    for (const id of pal.thread_ids ?? []) ids.add(id)
  }
  return ids
}

/** The Pal a thread belongs to, if any. */
export function palForThread(pals: readonly Pal[], threadId: ThreadId | null | undefined): Pal | undefined {
  if (!threadId) return undefined
  return pals.find((pal) => pal.canonical_thread_id === threadId || (pal.thread_ids ?? []).includes(threadId))
}

/** The threads a Pal's row reads its marks from: the canonical one first, never its learning review or consultation lanes. */
export function palThreads(pal: Pal): ThreadId[] {
  const consultations = new Set(pal.consultation_thread_ids ?? [])
  const ids = pal.canonical_thread_id ? [pal.canonical_thread_id] : []
  for (const id of pal.thread_ids ?? []) {
    if (!ids.includes(id) && id !== pal.review_thread_id && !consultations.has(id)) ids.push(id)
  }
  return ids
}

/** Whether the daemon supports tagging Pals in regular threads. */
export function supportsThreadPalMentions(features?: readonly string[] | null): boolean {
  return Boolean(features?.includes(FEATURE_THREAD_PAL_MENTIONS))
}

function inOrderScore(haystack: string, needle: string): boolean {
  let at = 0
  for (let i = 0; i < haystack.length && at < needle.length; i++) {
    if (haystack[i] === needle[at]) at++
  }
  return at === needle.length
}

function wordStartMatch(haystack: string, needle: string): boolean {
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    if (idx === 0 || /[\s\-_/]/.test(haystack[idx - 1]!)) return true
    idx = haystack.indexOf(needle, idx + 1)
  }
  return false
}

function mentionMatchScore(pal: Pal, query: string): number | null {
  if (!query) return 0
  const name = pal.profile.name.toLowerCase()
  const desc = pal.profile.description.toLowerCase()
  let best: number | null = null
  if (name === query) best = 0
  else if (name.startsWith(query)) best = 1
  else if (wordStartMatch(name, query)) best = 2
  else if (name.includes(query)) best = 4
  else if (inOrderScore(name, query)) best = 10

  if (desc) {
    const descScore = wordStartMatch(desc, query) ? 3 : desc.includes(query) ? 5 : null
    if (descScore !== null && (best === null || descScore < best)) best = descScore
  }
  return best
}

/**
 * Rank active Pals for the `@` mention picker in a regular thread.
 * Matches name (exact=0, prefix=1, word-start=2, substring=4, in-order=10) and
 * description (word-start=3, substring=5), breaking ties by recency, pinned,
 * latest activity, then name.
 */
export function rankMentionPals(
  pals: readonly Pal[],
  query: string,
  recentPalIds: readonly PalId[] = [],
  limit = 20,
): Pal[] {
  const q = query.trim().toLowerCase()
  if (limit <= 0) return []
  const recentRank = new Map<PalId, number>()
  recentPalIds.forEach((id, index) => {
    if (!recentRank.has(id)) recentRank.set(id, index)
  })
  const scored: { pal: Pal; score: number; recent: number }[] = []
  for (const pal of pals) {
    if (pal.status !== "active") continue
    if (pal.hidden && !q) continue
    const score = mentionMatchScore(pal, q)
    if (score === null) continue
    scored.push({ pal, score, recent: recentRank.get(pal.id) ?? Number.POSITIVE_INFINITY })
  }
  scored.sort(
    (a, b) =>
      a.score - b.score ||
      a.recent - b.recent ||
      Number(Boolean(b.pal.pinned)) - Number(Boolean(a.pal.pinned)) ||
      palActivityAt(b.pal).localeCompare(palActivityAt(a.pal)) ||
      byName(a.pal, b.pal),
  )
  return scored.slice(0, limit).map((item) => item.pal)
}

// ---- the row's mark ----

/** One mark per row. Waiting for you beats everything, then a problem, work in progress, unread, and paused. */
export type PalMark = "waiting" | "error" | "working" | "unread" | "paused" | "none"

export interface PalMarkInput {
  status: PalStatus
  attention?: PalAttention | null
  /** One of the Pal's threads waits on an approval or a question. */
  waiting: boolean
  /** One of the Pal's threads has a turn running. */
  working: boolean
  /** One of the Pal's threads has a reply the user has not read. */
  unread: boolean
}

export function palMark(input: PalMarkInput): PalMark {
  if (input.waiting || input.attention?.reason === "blocked") return "waiting"
  if (input.status === "error" || input.attention) return "error"
  if (input.working) return "working"
  if (input.unread) return "unread"
  if (input.status === "paused") return "paused"
  return "none"
}

export const PAL_MARK_LABEL: Record<PalMark, string> = {
  waiting: "Waiting for you",
  error: "Needs attention",
  working: "Working",
  unread: "Unread",
  paused: "Paused",
  none: "",
}

/** The short status line under a Pal's name in its header. */
export function palStatusLine(pal: Pal, mark: PalMark): string {
  if (mark === "error" && pal.attention?.message) return pal.attention.message
  if (mark !== "none") return PAL_MARK_LABEL[mark]
  return pal.status === "archived" ? "Archived" : ""
}

// ---- the avatar ----

/** The letter a preset or missing avatar shows. */
export function palInitial(name: string): string {
  const letter = firstGrapheme(name.trim())
  return letter ? letter.toUpperCase() : "P"
}

/** The hue a Pal's colored initial uses: its own, else one taken from its id so it stays put. */
export function palHue(seed: string, hue?: number | null): number {
  if (typeof hue === "number" && Number.isFinite(hue)) return ((Math.round(hue) % 360) + 360) % 360
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 360
  return h
}

/** Characters as the daemon counts them (Unicode scalar values). */
export const palCharCount = (text: string): number => [...text].length

// ---- the settings form ----

/** What the settings drawer edits. Avatar images go through `pals.avatar.set`, so an image avatar never travels in an update. */
export interface PalForm {
  name: string
  description: string
  avatar: PalAvatar
  hue: number | null
  soul: string
  user_context: string
  system_prompt: string
  capabilities: PalCapabilities
}
export type PalField = keyof PalForm
export const PAL_FIELDS: readonly PalField[] = ["name", "description", "avatar", "hue", "soul", "user_context", "system_prompt", "capabilities"]

export function palForm(pal: Pal): PalForm {
  const p = pal.profile
  return {
    name: p.name,
    description: p.description,
    avatar: p.avatar,
    hue: p.hue ?? null,
    soul: p.soul,
    user_context: p.user_context,
    system_prompt: p.system_prompt,
    capabilities: p.capabilities,
  }
}

/** Deep equality for plain JSON values, ignoring key order and treating a missing key like `null`. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return a == null && b == null
  if (typeof a !== "object" || typeof b !== "object") return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, i) => sameJson(item, b[i]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) if (!sameJson(left[key], right[key])) return false
  return true
}

/** The fields `form` changed against `base`. */
export function changedPalFields(base: PalForm, form: PalForm): PalField[] {
  return PAL_FIELDS.filter((field) => !sameJson(base[field], form[field]))
}

/**
 * The `pals.update` call for the fields `form` changed against `base`, or null when nothing changed. An image avatar is left
 * out (its bytes go through `pals.avatar.set`), and so is a cleared hue, which the wire cannot express.
 */
export function palUpdateParams(palId: string, expectedVersion: number, base: PalForm, form: PalForm): PalsUpdateParams | null {
  const params: PalsUpdateParams = { pal_id: palId, expected_version: expectedVersion }
  let any = false
  for (const field of changedPalFields(base, form)) {
    switch (field) {
      case "avatar":
        if (form.avatar.kind === "image") continue
        params.avatar = form.avatar
        break
      case "hue":
        if (form.hue == null) continue
        params.hue = form.hue
        break
      case "capabilities":
        params.capabilities = form.capabilities
        break
      default:
        params[field] = form[field]
    }
    any = true
  }
  return any ? params : null
}

/**
 * After a version conflict: start from the newer copy and put back every field the user changed since `base`, so their edits
 * survive and the other side's edits to untouched fields land.
 */
export function rebasePalForm(base: PalForm, mine: PalForm, theirs: PalForm): PalForm {
  const next = { ...theirs }
  for (const field of changedPalFields(base, mine)) (next as Record<PalField, unknown>)[field] = mine[field]
  return next
}

// ---- the create form ----

/** The create dialog's fields. */
export interface PalDraft {
  name: string
  description: string
  avatar: PalAvatar | null
  hue: number | null
  soul: string
}
export type PalDraftField = keyof PalDraft

export const EMPTY_PAL_DRAFT: PalDraft = { name: "", description: "", avatar: null, hue: null, soul: "" }

/** Fill a preset into the fields the user has not changed; a field they touched keeps their value. */
export function applyPalPreset(draft: PalDraft, touched: ReadonlySet<PalDraftField>, preset: PalPreset): PalDraft {
  const next = { ...draft }
  if (!touched.has("name")) next.name = preset.name
  if (!touched.has("description")) next.description = preset.description
  if (!touched.has("avatar")) next.avatar = preset.avatar
  if (!touched.has("hue")) next.hue = preset.hue ?? null
  if (!touched.has("soul")) next.soul = preset.soul
  return next
}

type LimitedField = "name" | "description" | "soul" | "user_context" | "system_prompt"
const LIMITS: Record<LimitedField, { max: number; label: string }> = {
  name: { max: PAL_NAME_MAX_CHARS, label: "Name" },
  description: { max: PAL_DESCRIPTION_MAX_CHARS, label: "Introduction" },
  soul: { max: PAL_SOUL_MAX_CHARS, label: "Personality" },
  user_context: { max: PAL_USER_CONTEXT_MAX_CHARS, label: "What it knows about you" },
  system_prompt: { max: PAL_SYSTEM_PROMPT_MAX_CHARS, label: "System prompt" },
}
const counts = new Intl.NumberFormat("en-US")

/** The limit a text field has, for its counter. */
export const palFieldLimit = (field: LimitedField): number => LIMITS[field].max

/** "Personality is 12,040 of 12,000 characters", or null when it fits. */
export function overLimit(field: LimitedField, text: string): string | null {
  const { max, label } = LIMITS[field]
  const count = palCharCount(text)
  return count > max ? `${label} is ${counts.format(count)} of ${counts.format(max)} characters` : null
}

/** "1,204 / 12,000": a text field's live counter. */
export const charCounter = (text: string, max: number): string => `${counts.format(palCharCount(text))} / ${counts.format(max)}`

/** What keeps a draft from being created, by field: shown beside the field while Create stays pressable. */
export function palDraftProblems(draft: PalDraft): Partial<Record<"name" | "description" | "soul", string>> {
  const problems: Partial<Record<"name" | "description" | "soul", string>> = {}
  if (!draft.name.trim()) problems.name = "Add a name"
  for (const field of ["name", "description", "soul"] as const) {
    const problem = overLimit(field, draft[field])
    if (problem && !problems[field]) problems[field] = problem
  }
  return problems
}

/** What keeps the settings form from saving, by field. */
export function palFormProblems(form: PalForm): Partial<Record<LimitedField, string>> {
  const problems: Partial<Record<LimitedField, string>> = {}
  if (!form.name.trim()) problems.name = "Add a name"
  for (const field of Object.keys(LIMITS) as LimitedField[]) {
    const problem = overLimit(field, form[field])
    if (problem && !problems[field]) problems[field] = problem
  }
  return problems
}

/** The `pals.create` call for a draft. An image avatar is set after creation, so it is left out here. */
export function palCreateParams(draft: PalDraft): PalsCreateParams {
  const params: PalsCreateParams = { name: draft.name.trim() }
  if (draft.description.trim()) params.description = draft.description.trim()
  if (draft.avatar && draft.avatar.kind !== "image") params.avatar = draft.avatar
  if (draft.hue != null) params.hue = draft.hue
  if (draft.soul.trim()) params.soul = draft.soul
  return params
}

// ---- saved memories ----

export const MEMORY_GROUPS: readonly { type: MemoryType; label: string }[] = [
  { type: "user", label: "About you" },
  { type: "feedback", label: "Preferences" },
  { type: "project", label: "Projects" },
  { type: "reference", label: "References" },
]

/** A project's memory is grouped by what it holds instead. */
export const PROJECT_MEMORY_GROUPS: readonly { type: ProjectMemoryKind; label: string }[] = [
  { type: "preference", label: "Preferences" },
  { type: "decision", label: "Decisions" },
  { type: "fix", label: "Fixes" },
  { type: "goal", label: "Finished work" },
]

export interface MemoryGroup<T> {
  type: MemoryType | ProjectMemoryKind
  label: string
  entries: T[]
}

/**
 * Entries grouped About you, Preferences, Projects, References, or a project's own by Preferences, Decisions, Fixes, Finished
 * work, newest first in each; empty groups and unknown types are left out.
 */
export function groupMemoryEntries<T extends { type: string; updated_at: string; name: string; project?: ProjectMemoryDetails }>(entries: readonly T[]): MemoryGroup<T>[] {
  const groups: readonly { type: MemoryType | ProjectMemoryKind; label: string }[] = entries.some((entry) => entry.project) ? PROJECT_MEMORY_GROUPS : MEMORY_GROUPS
  return groups.flatMap(({ type, label }) => {
    const items = entries.filter((entry) => (entry.project?.kind ?? entry.type) === type).sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.name.localeCompare(b.name))
    return items.length ? [{ type, label, entries: items }] : []
  })
}

/** The opening line a list row shows: the description, else the body's first non-empty line. */
export function memoryPreview(entry: { description?: string; body?: string }): string {
  const source = entry.description?.trim() ? entry.description : entry.body ?? ""
  return source.split("\n").map((line) => line.trim()).find(Boolean) ?? ""
}

export const memoryScopeKey = (scope: MemoryScope): string =>
  scope.kind === "user" ? "user" : scope.kind === "pal" ? `pal:${scope.pal_id}` : `project:${scope.project_id}`
export const sameMemoryScope = (a: MemoryScope | null | undefined, b: MemoryScope | null | undefined): boolean =>
  !!a && !!b && memoryScopeKey(a) === memoryScopeKey(b)

// ---- memory receipts ----

/** A `koko_memory` call under any harness's spelling (`mcp__koko__koko_memory`, `koko_memory`). */
export function isPalMemoryTool(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === PAL_MEMORY_TOOL || new RegExp(`(?:^|[^a-z0-9])${PAL_MEMORY_TOOL}$`).test(lower)
}

/** One tool call as the transcript holds it. */
export interface PalMemoryCall {
  name: string
  input: unknown
  output: unknown
  isError: boolean
  complete: boolean
}

export interface MemoryReceipt {
  /** Where the entry lives; null when the call did not say and the scope could not be told. */
  scope: MemoryScope | null
  name: string
  title: string
  action: "created" | "updated"
}

export interface MemoryReceipts {
  /** Entries a write or consolidate saved, in call order, one per entry. */
  remembered: MemoryReceipt[]
  /** Distinct entries read, searched or listed. */
  read: number
}

type Fields = Record<string, unknown>
const text = (value: unknown): string => (typeof value === "string" ? value : "")

function scopeOf(label: unknown, palId: string | null): MemoryScope | null {
  if (label === "user") return { kind: "user" }
  if (label === "pal" && palId) return { kind: "pal", pal_id: palId }
  return null
}

function inputOf(input: unknown): Fields {
  return findToolJson(input, (value) => (typeof value.action === "string" ? value : null)) ?? {}
}

/**
 * What a turn's `koko_memory` calls amount to: the entries saved ("Remembered: <title>") and how many entries were read
 * ("Read N memories"). Failed and running calls count for nothing.
 */
export function palMemoryReceipts(calls: readonly PalMemoryCall[], palId: string | null): MemoryReceipts {
  const remembered = new Map<string, MemoryReceipt>()
  const read = new Set<string>()
  let anonymous = 0
  for (const call of calls) {
    if (!call.complete || call.isError || !isPalMemoryTool(call.name)) continue
    const input = inputOf(call.input)
    const action = text(input.action)
    if (action === "write" || action === "consolidate") {
      const out = findToolJson(call.output, (value) => (typeof value.title === "string" && typeof value.name === "string" ? value : null))
      const name = text(out?.name) || text(input.name)
      const title = text(out?.title) || text(input.title) || name
      if (!name && !title) continue
      const scope = scopeOf(out?.scope ?? input.scope, palId)
      const receipt: MemoryReceipt = { scope, name, title, action: out?.action === "created" ? "created" : "updated" }
      const key = `${scope ? memoryScopeKey(scope) : "?"}:${name || title}`
      const before = remembered.get(key)
      remembered.delete(key)
      remembered.set(key, before && before.action === "updated" ? { ...receipt, action: "updated" } : receipt)
      continue
    }
    if (action === "read") {
      const out = findToolJson(call.output, (value) => (typeof value.name === "string" ? value : null))
      const name = text(out?.name) || text(input.name)
      if (name) read.add(`${text(out?.scope ?? input.scope)}:${name}`)
      else anonymous += 1
      continue
    }
    if (action === "search" || action === "list") {
      const key = action === "search" ? "hits" : "entries"
      const out: Fields | null = findToolJson(call.output, (value) => (Array.isArray(value[key]) || typeof value.count === "number" ? value : null))
      const listed = out ? out[key] : undefined
      const items: unknown[] | null = Array.isArray(listed) ? listed : null
      if (items) {
        for (const item of items) {
          const entry = item && typeof item === "object" ? (item as Fields) : {}
          const name = text(entry.name)
          if (name) read.add(`${text(entry.scope)}:${name}`)
          else anonymous += 1
        }
      } else if (out && typeof out.count === "number") anonymous += Math.max(0, Math.floor(out.count))
    }
  }
  return { remembered: [...remembered.values()], read: read.size + anonymous }
}

/** "Read 1 memory", "Read 3 memories". */
export const readMemoriesLabel = (count: number): string => `Read ${count} ${count === 1 ? "memory" : "memories"}`

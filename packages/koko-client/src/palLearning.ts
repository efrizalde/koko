// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Koko Pals learning (#248), the parts clients compute themselves:
// - a Pal drafted from a description (`pals.drafts.create`) filled into the New Pal form, and the create call that applies it;
// - "Learned skill: <name>" receipts, derived from a turn's file tool calls that write under the Pal's `skills/` folder
//   (the upstream `botLearningTracker.ts` reads the same Write, Edit and file-change calls; no wire type is needed);
// - the line the settings drawer shows for the last learning review.
import type { PalDraft as GeneratedPalDraft, PalLearningRun, PalsCreateParams } from "./types.ts"
import { palCreateParams, type PalDraft, type PalDraftField } from "./pals.ts"

/** Fill a generated draft into the New Pal form: fields the user changed keep their value, like a preset. */
export function applyGeneratedDraft(form: PalDraft, touched: ReadonlySet<PalDraftField>, draft: GeneratedPalDraft): PalDraft {
  const next = { ...form }
  if (!touched.has("name")) next.name = draft.name
  if (!touched.has("description")) next.description = draft.description
  if (!touched.has("avatar")) next.avatar = draft.avatar
  if (!touched.has("soul")) next.soul = draft.soul
  return next
}

/**
 * The create call for a form that took a draft: the draft's id (so its skills are written), and no soul while it is still the
 * draft's own, so the daemon composes it again with the final name and introduction.
 */
export function palCreateParamsWithDraft(form: PalDraft, draft: GeneratedPalDraft | null): PalsCreateParams {
  const params = palCreateParams(form)
  if (!draft) return params
  params.draft_id = draft.draft_id
  if (params.soul !== undefined && params.soul.trim() === draft.soul.trim()) delete params.soul
  return params
}

/** One tool call as the transcript holds it. */
export interface FileToolCall {
  name: string
  input: unknown
  isError: boolean
  complete: boolean
}

export interface SkillReceipt {
  /** The skill's folder under `skills/`. */
  name: string
  action: "created" | "updated"
}

type Fields = Record<string, unknown>

function fieldsOf(input: unknown): Fields {
  if (input && typeof input === "object" && !Array.isArray(input)) return input as Fields
  if (typeof input === "string" && input.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(input)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Fields
    } catch {
      return {}
    }
  }
  return {}
}

const PATH_KEYS = ["file_path", "path", "filepath", "target_file", "filename"] as const

/** The files a call writes and whether each is new, or nothing for a call that writes no file. */
function writes(call: FileToolCall): { path: string; created: boolean }[] {
  const name = call.name.toLowerCase().replace(/^.*__/, "")
  const input = fieldsOf(call.input)
  if (name === "write" || name === "edit" || name === "multiedit" || name === "notebookedit") {
    const path = PATH_KEYS.map((key) => input[key]).find((value): value is string => typeof value === "string" && value.trim() !== "")
    return path ? [{ path, created: name === "write" }] : []
  }
  if (name === "file_change" && Array.isArray(input.changes)) {
    return input.changes.flatMap((change) => {
      const fields = fieldsOf(change)
      const kind = fieldsOf(fields.kind).type
      const path = typeof fields.path === "string" ? fields.path : ""
      if (!path || (kind !== "add" && kind !== "update")) return []
      const moved = fieldsOf(fields.kind).move_path
      return [{ path: typeof moved === "string" && moved ? moved : path, created: kind === "add" }]
    })
  }
  if (name === "apply_patch") {
    const patch = typeof call.input === "string" ? call.input : typeof input.input === "string" ? input.input : typeof input.patch === "string" ? input.patch : ""
    const found: { path: string; created: boolean }[] = []
    for (const line of patch.split("\n")) {
      const add = /^\*\*\* Add File: (.+)$/.exec(line.trim())
      const update = /^\*\*\* (?:Update File|Move to): (.+)$/.exec(line.trim())
      if (add) found.push({ path: add[1].trim(), created: true })
      else if (update) found.push({ path: update[1].trim(), created: false })
    }
    return found
  }
  return []
}

function normalize(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "")
}

/** The skill folder a path writes into, when it is inside `<home>/skills/`. */
export function skillOfPath(path: string, homeDir: string): string | null {
  const home = normalize(homeDir)
  const file = normalize(path)
  const prefix = `${home}/skills/`
  const relative = file.startsWith(prefix) ? file.slice(prefix.length) : null
  if (!relative) return null
  const [folder, ...rest] = relative.split("/")
  if (!folder || rest.length === 0 || folder.startsWith(".") || folder === ".." || rest.includes("..")) return null
  return folder
}

/**
 * The skills a turn created or changed, one receipt each in call order: a skill the turn made counts as created even when a
 * later call edited it again. Failed and running calls count for nothing.
 */
export function palSkillReceipts(calls: readonly FileToolCall[], homeDir: string | null | undefined): SkillReceipt[] {
  if (!homeDir) return []
  const receipts = new Map<string, SkillReceipt>()
  for (const call of calls) {
    if (!call.complete || call.isError) continue
    for (const write of writes(call)) {
      const name = skillOfPath(write.path, homeDir)
      if (!name) continue
      const before = receipts.get(name)
      receipts.set(name, { name, action: before?.action === "created" || write.created ? "created" : "updated" })
    }
  }
  return [...receipts.values()]
}

export const learnedSkillLabel = (receipt: SkillReceipt): string => `Learned skill: ${receipt.name}`

/** What the last review did, for the settings drawer: "Updated memories or skills" and the like. */
export function learningRunOutcome(run: PalLearningRun): string {
  switch (run.outcome) {
    case "running":
      return "Running now"
    case "updated":
      return "Updated memories or skills"
    case "no_changes":
      return "Nothing to change"
    case "failed":
      return "Did not finish"
  }
}

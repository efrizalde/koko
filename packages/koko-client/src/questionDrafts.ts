// Draft answers to pending questions, kept so a question that closes without
// a recorded answer (expired, declined, or dismissed) can give the user's own
// words and attachments back instead of losing them. A draft is saved only for
// answers the user actually touched (a card's pre-picked default is not an
// answer), never for secret questions, and it is cleared once the question is
// answered or its draft has been returned or dismissed. Restoring formats each answer
// the way "Reply in chat" does and merges it into the composer without
// duplicating text that is already there. Nothing here sends anything.
import { replyInChatMessage } from "./requestCards.ts"

/** A file or picture added to a question card, in the shape the card holds it. */
export interface QuestionDraftAttachment {
  kind: "image" | "file" | "window"
  name: string
  asset_id?: string | null
  /** Absolute path, for a file. */
  path?: string | null
}

export interface QuestionDraftAnswer {
  /** The question's id within its card. */
  id: string
  /** The question text, for the restored line's prefix. */
  title: string
  selected: string[]
  custom: string
  attachments?: QuestionDraftAttachment[]
  /** The user picked or typed something for this question. */
  touched: boolean
}

export interface QuestionDraft {
  /** The approval id, or `async:<request id>` for an async question. */
  key: string
  threadId: string
  answers: QuestionDraftAnswer[]
  updatedAt: number
  /** The question closed without an answer and no composer took the draft back yet,
   *  so it stays saved for the restore notice instead of being cleared. */
  restorePending?: boolean
}

export type QuestionDrafts = Record<string, QuestionDraft>

/** The answer values one draft answer holds: its picks, plus its typed text. */
export function draftAnswerValues(answer: QuestionDraftAnswer): string[] {
  const custom = answer.custom.trim()
  return [...answer.selected, ...(custom ? [custom] : [])]
}

/** A draft is worth keeping only when a touched answer actually says something. */
export function draftWorthSaving(draft: QuestionDraft): boolean {
  return draft.answers.some((answer) => answer.touched && (draftAnswerValues(answer).length > 0 || (answer.attachments?.length ?? 0) > 0))
}

/** The composer lines a draft restores, in question order; unanswered questions contribute nothing. */
export function draftRestoreLines(draft: QuestionDraft): string[] {
  return draft.answers.flatMap((answer) => {
    const values = answer.touched ? draftAnswerValues(answer) : []
    return values.length ? [replyInChatMessage(answer.title, values.join(", "))] : []
  })
}

/** The attachments a draft returns, in question order, each file or upload once. */
export function draftRestoreAttachments(draft: QuestionDraft): QuestionDraftAttachment[] {
  const seen = new Set<string>()
  return draft.answers.flatMap((answer) => {
    if (!answer.touched) return []
    return (answer.attachments ?? []).filter((item) => {
      const key = item.asset_id ? `asset:${item.asset_id}` : item.path ? `path:${item.path}` : ""
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
  })
}

/** The lines for several expired drafts, in the order their questions expired. */
export function expiredRestoreLines(drafts: QuestionDrafts, expiredKeys: readonly string[]): string[] {
  return expiredKeys.flatMap((key) => {
    const draft = drafts[key]
    return draft ? draftRestoreLines(draft) : []
  })
}

/** Merge restored lines into composer text: lines already present are skipped, the rest
 *  append after the existing draft. The existing text is never rewritten. */
export function mergeRestoreText(existing: string, lines: readonly string[]): string {
  const seen = new Set<string>()
  const fresh = lines.filter((line) => {
    if (!line || existing.includes(line) || seen.has(line)) return false
    seen.add(line)
    return true
  })
  if (!fresh.length) return existing
  const joined = fresh.join("\n\n")
  return existing.trim() ? `${existing.replace(/\s+$/, "")}\n\n${joined}` : joined
}

/** Whether two saved answer sets are exactly the same draft content. A send
 * that waited clears the saved draft only when this still holds, so answers
 * typed while it was in flight are a newer draft and stay. `updatedAt` is
 * not content: re-saving the same answers does not make them newer. */
export function sameQuestionDraftAnswers(
  a: readonly QuestionDraftAnswer[] | undefined,
  b: readonly QuestionDraftAnswer[] | undefined,
): boolean {
  if (!a || !b) return a === b
  if (a.length !== b.length) return false
  return a.every((answer, index) => {
    const other = b[index]!
    return answer.id === other.id
      && answer.title === other.title
      && answer.custom === other.custom
      && answer.touched === other.touched
      && answer.selected.length === other.selected.length
      && answer.selected.every((value, at) => value === other.selected[at])
      && (answer.attachments?.length ?? 0) === (other.attachments?.length ?? 0)
      && (answer.attachments ?? []).every((item, at) => {
        const held = other.attachments![at]!
        return item.kind === held.kind && item.name === held.name && (item.asset_id ?? null) === (held.asset_id ?? null) && (item.path ?? null) === (held.path ?? null)
      })
  })
}

/**
 * Saved drafts read back at launch meet whatever was typed while the read
 * was in flight: a draft typed meanwhile wins over its saved copy, and a
 * draft cleared meanwhile (deleted, sent, or declined) stays cleared
 * instead of the saved copy resurrecting over the newer state.
 */
export function mergeKeptQuestionDrafts(
  kept: QuestionDrafts,
  current: QuestionDrafts,
  clearedKeys: ReadonlySet<string>,
): QuestionDrafts {
  const merged: QuestionDrafts = {}
  for (const [key, draft] of Object.entries(kept)) {
    if (!clearedKeys.has(key)) merged[key] = draft
  }
  return { ...merged, ...current }
}

/** Keep at most `cap` drafts, dropping the oldest first. */
export function pruneQuestionDrafts(drafts: QuestionDrafts, cap = 50): QuestionDrafts {
  const entries = Object.entries(drafts)
  if (entries.length <= cap) return drafts
  const kept = entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, cap)
  return Object.fromEntries(kept)
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [])

/** Saved drafts read back defensively: anything malformed is dropped, never thrown on. */
export function parseQuestionDrafts(raw: unknown): QuestionDrafts {
  if (!isRecord(raw)) return {}
  const out: QuestionDrafts = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value) || typeof value.threadId !== "string" || !Array.isArray(value.answers)) continue
    const answers: QuestionDraftAnswer[] = value.answers.flatMap((answer) => {
      if (!isRecord(answer) || typeof answer.id !== "string" || typeof answer.title !== "string") return []
      const attachments: QuestionDraftAttachment[] = (Array.isArray(answer.attachments) ? answer.attachments : []).flatMap((item) => {
        if (!isRecord(item) || typeof item.name !== "string" || !item.name) return []
        if (item.kind !== "image" && item.kind !== "file" && item.kind !== "window") return []
        const asset_id = typeof item.asset_id === "string" && item.asset_id ? item.asset_id : null
        const path = typeof item.path === "string" && item.path ? item.path : null
        return asset_id || path ? [{ kind: item.kind, name: item.name, asset_id, path }] : []
      })
      return [{
        id: answer.id,
        title: answer.title,
        selected: strings(answer.selected),
        custom: typeof answer.custom === "string" ? answer.custom : "",
        ...(attachments.length ? { attachments } : {}),
        touched: answer.touched === true,
      }]
    })
    const draft: QuestionDraft = { key, threadId: value.threadId, answers, updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0, ...(value.restorePending === true ? { restorePending: true } : {}) }
    if (draftWorthSaving(draft)) out[key] = draft
  }
  return pruneQuestionDrafts(out)
}

// Draft answers to pending questions, kept in the UI state file so they survive
// navigation and restart (`packages/koko-client/src/questionDrafts.ts` holds the
// shape and the restore rules). A draft lives from the first pick or keystroke
// until the question is answered or its draft has been returned or dismissed.
import { useSyncExternalStore } from 'react'
import { draftWorthSaving, parseQuestionDrafts, pruneQuestionDrafts, type QuestionDraft, type QuestionDrafts } from '../../../../packages/koko-client/src/questionDrafts.ts'
import { load, save } from '../shell/persist.ts'

const KEY = 'koko.question.drafts'

let drafts: QuestionDrafts = parseQuestionDrafts(load<unknown>(KEY, {}))
const listeners = new Set<() => void>()

function publish(next: QuestionDrafts) {
  drafts = pruneQuestionDrafts(next)
  save(KEY, drafts)
  listeners.forEach((fn) => fn())
}

export function questionDraft(key: string): QuestionDraft | undefined {
  return drafts[key]
}

export function saveQuestionDraft(draft: QuestionDraft) {
  if (!draftWorthSaving(draft)) {
    clearQuestionDraft(draft.key)
    return
  }
  publish({ ...drafts, [draft.key]: draft })
}

/** A declined question no composer took back: keep its draft for the restore notice. */
export function markQuestionDraftRestorePending(key: string) {
  const draft = drafts[key]
  if (!draft || draft.restorePending) return
  publish({ ...drafts, [key]: { ...draft, restorePending: true } })
}

export function clearQuestionDraft(key: string) {
  if (!(key in drafts)) return
  const next = { ...drafts }
  delete next[key]
  publish(next)
}

export function useQuestionDrafts(): QuestionDrafts {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    () => drafts,
    () => drafts,
  )
}

import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// The store persists through the UI state file; point it at a scratch dir before importing.
process.env.KOKO_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'koko-question-drafts-'))
const { clearQuestionDraft, questionDraft, saveQuestionDraft } = await import('./questionDrafts.ts')

const draft = (custom: string, touched = true) => ({
  key: 'a1',
  threadId: 't1',
  updatedAt: 1,
  answers: [{ id: 'q1', title: 'Which layout?', selected: [], custom, touched }],
})

describe('question draft store', () => {
  test('a touched answer is kept and read back', () => {
    saveQuestionDraft(draft('rows please'))
    expect(questionDraft('a1')?.answers[0]?.custom).toBe('rows please')
  })

  test('an untouched or emptied answer keeps nothing', () => {
    saveQuestionDraft(draft('rows please', false))
    expect(questionDraft('a1')).toBeUndefined()
    saveQuestionDraft(draft('rows please'))
    saveQuestionDraft(draft(''))
    expect(questionDraft('a1')).toBeUndefined()
  })

  test('clearing forgets the draft', () => {
    saveQuestionDraft(draft('rows please'))
    clearQuestionDraft('a1')
    expect(questionDraft('a1')).toBeUndefined()
    clearQuestionDraft('a1')
  })
})

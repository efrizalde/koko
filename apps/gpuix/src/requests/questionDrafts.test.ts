import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// The store persists through the UI state file; point it at a scratch dir before importing.
process.env.KOKO_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'koko-question-drafts-'))
const { clearQuestionDraft, markQuestionDraftRestorePending, questionDraft, saveQuestionDraft } = await import('./questionDrafts.ts')
const { draftRestoreAttachments, draftRestoreLines, mergeRestoreText, parseQuestionDrafts } = await import('../../../../packages/koko-client/src/questionDrafts.ts')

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

describe('declined question draft', () => {
  const withAttachment = {
    key: 'a2',
    threadId: 't1',
    updatedAt: 2,
    answers: [{
      id: 'q1', title: 'Which layout?', selected: [], custom: 'rows please', touched: true,
      attachments: [
        { kind: 'image' as const, name: 'shot.png', asset_id: 'asset1' },
        { kind: 'file' as const, name: 'notes.md', path: '/tmp/notes.md' },
        { kind: 'image' as const, name: 'shot again.png', asset_id: 'asset1' },
      ],
    }],
  }

  test('typed text and attachments return, each attachment once', () => {
    saveQuestionDraft(withAttachment)
    const kept = questionDraft('a2')!
    expect(draftRestoreLines(kept)).toEqual(['For \u201cWhich layout?\u201d: rows please'])
    expect(draftRestoreAttachments(kept).map((item) => item.name)).toEqual(['shot.png', 'notes.md'])
    clearQuestionDraft('a2')
  })

  test('an attachment alone is worth keeping, untouched answers return nothing', () => {
    const only = { ...withAttachment, answers: [{ ...withAttachment.answers[0]!, custom: '' }] }
    saveQuestionDraft(only)
    expect(questionDraft('a2')).toBeDefined()
    expect(draftRestoreAttachments({ ...only, answers: [{ ...only.answers[0]!, touched: false }] })).toEqual([])
    clearQuestionDraft('a2')
  })

  test('a draft no composer took back stays marked, and survives a reload parse', () => {
    saveQuestionDraft(withAttachment)
    markQuestionDraftRestorePending('a2')
    expect(questionDraft('a2')?.restorePending).toBe(true)
    const parsed = parseQuestionDrafts(JSON.parse(JSON.stringify({ a2: questionDraft('a2') })))
    expect(parsed['a2']?.restorePending).toBe(true)
    expect(parsed['a2']?.answers[0]?.attachments).toHaveLength(3)
    clearQuestionDraft('a2')
  })

  test('returned text appends after existing composer text and never duplicates', () => {
    const line = 'For \u201cWhich layout?\u201d: rows please'
    expect(mergeRestoreText('already typed', [line])).toBe(`already typed\n\n${line}`)
    expect(mergeRestoreText(`already typed\n\n${line}`, [line])).toBe(`already typed\n\n${line}`)
    expect(mergeRestoreText('', [])).toBe('')
  })
})

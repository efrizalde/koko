import { describe, expect, test } from 'bun:test'
import { buildStructuredTextParts } from '../../../../packages/koko-client/src/composerTokens.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { ContentPart } from '../../../../packages/koko-client/src/types.ts'
import { draftReferences, idleRecall, partsToDraft, recallDown, recallEdited, recallHistory, recallUp } from './promptDraft.ts'

const user = (id: string, parts: ContentPart[]): Block =>
  ({ kind: 'user', id, turnId: 't1', at: '2026-01-01T00:00:00Z', seq: 1, message: { parts } }) as Block

describe('partsToDraft', () => {
  test('text, file mentions, skills and item mentions round-trip to the same parts', () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'fix ' },
      { type: 'file_mention', path: 'src/app.ts' },
      { type: 'text', text: ' with ' },
      { type: 'skill', name: 'review', path: '/skills/review' },
      { type: 'text', text: ' for ' },
      { type: 'mention', name: 'login-task', path: 'tasks/login', display_name: 'Fix login' },
    ]
    const draft = partsToDraft(parts)
    expect(draft.text).toBe('fix @src/app.ts with $review for @"Fix login"')
    const refs = draftReferences(draft.references)
    const rebuilt = buildStructuredTextParts(draft.text, refs.mentioned, [...refs.picked.values()], refs.threads, [], refs.mentions)
    expect(rebuilt).toEqual(parts)
  })

  test('a folder mention with spaces and parentheses round-trips intact', () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'look in ' },
      { type: 'mention', name: 'My Notes (draft)', path: 'koko://folder/docs%2FMy%20Notes%20(draft)', display_name: 'My Notes (draft)' },
      { type: 'text', text: ' please' },
    ]
    const draft = partsToDraft(parts)
    expect(draft.text).toBe('look in @"My Notes (draft)" please')
    const refs = draftReferences(draft.references)
    const rebuilt = buildStructuredTextParts(draft.text, refs.mentioned, [], refs.threads, [], refs.mentions)
    expect(rebuilt).toEqual(parts)
  })

  test('a thread reference restores its chip, and two same-titled threads stay distinct', () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'see ' },
      { type: 'thread_reference', thread_id: 'a' as never, title: 'Plan', project_id: null },
      { type: 'text', text: ' and ' },
      { type: 'thread_reference', thread_id: 'b' as never, title: 'Plan', project_id: null },
    ]
    const draft = partsToDraft(parts)
    expect(draft.text).toBe('see @"Plan" and @"Plan (2)"')
    const refs = draftReferences(draft.references)
    const rebuilt = buildStructuredTextParts(draft.text, refs.mentioned, [], refs.threads, [], [])
    expect(rebuilt).toEqual(parts)
  })

  test('pull request, project and model references restore their chips', () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'review ' },
      { type: 'pull_request_reference', owner: 'acme', repo: 'app', number: 42, url: 'https://github.com/acme/app/pull/42', title: 'Fix login', project_id: 'p1' as never },
      { type: 'text', text: ' with ' },
      { type: 'pull_request_reference', owner: 'acme', repo: 'web', number: 42, url: 'https://github.com/acme/web/pull/42', title: 'Fix login', project_id: 'p2' as never },
      { type: 'text', text: ' in ' },
      { type: 'mention', name: 'Web', path: 'koko://project/p2', display_name: 'Web' },
      { type: 'text', text: ' via ' },
      { type: 'mention', name: 'openai/gpt-5', path: 'koko://model/codex/default/openai%2Fgpt-5', display_name: 'GPT-5 · Codex' },
    ]
    const draft = partsToDraft(parts)
    expect(draft.text).toBe('review #42 with #42 · web in @"Web" via @"GPT-5 · Codex"')
    const refs = draftReferences(draft.references)
    const rebuilt = buildStructuredTextParts(draft.text, refs.mentioned, [], refs.threads, [], refs.mentions, refs.pulls)
    expect(rebuilt).toEqual(parts)
    // Drafts stored before pull references existed still load.
    const legacy = draftReferences({ mentioned: [], picked: [], threads: [], mentions: [] })
    expect(legacy.pulls).toEqual([])
  })

  test('attachments take the labels their tokens name; unmentioned ones get the next free label', () => {
    // As sent: a mentioned attachment rides after its first token, an unmentioned one at the end.
    const parts: ContentPart[] = [
      { type: 'text', text: 'compare @image2' },
      { type: 'attachment', asset_id: 'a2' as never, name: 'two.png', media_type: 'image/png', size: 20 },
      { type: 'text', text: ' with @image1' },
      { type: 'attachment', asset_id: 'a1' as never, name: 'one.png', media_type: 'image/png', size: 10 },
      { type: 'text', text: ' and the log' },
      { type: 'attachment', asset_id: 'a3' as never, name: 'log.txt', media_type: 'text/plain', size: 30 },
    ]
    const draft = partsToDraft(parts)
    expect(draft.attachments.map((a) => [a.asset_id, a.label])).toEqual([['a2', 'image2'], ['a1', 'image1'], ['a3', 'file1']])
    // Restored from the sent prompt, so every seed is borrowed from the
    // original thread and keeps its original file name.
    expect(draft.attachments.map((a) => [a.name, a.borrowed])).toEqual([['two.png', true], ['one.png', true], ['log.txt', true]])
    const refs = draft.attachments.map((a) => ({ token: `@${a.label}`, part: { type: 'attachment' as const, asset_id: a.asset_id as never, name: a.name, media_type: a.media_type, size: a.size } }))
    expect(buildStructuredTextParts(draft.text, new Set(), [], [], refs, [])).toEqual(parts.slice(0, 5))
  })

  test('a pasted-text chip takes its @pastedN label back', () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'summarize @pasted2' },
      { type: 'attachment', asset_id: 'p2' as never, name: 'pasted-text-2.txt', media_type: 'text/plain', size: 12 },
    ]
    const draft = partsToDraft(parts)
    expect(draft.text).toBe('summarize @pasted2')
    expect(draft.attachments.map((a) => [a.asset_id, a.label])).toEqual([['p2', 'pasted2']])
    const refs = draft.attachments.map((a) => ({ token: `@${a.label}`, part: { type: 'attachment' as const, asset_id: a.asset_id as never, name: a.name, media_type: a.media_type, size: a.size } }))
    expect(buildStructuredTextParts(draft.text, new Set(), [], [], refs, [])).toEqual(parts)
  })

  test('raw image seeds, files and multiple pastes keep their labels across reorder and recall', () => {
    const draft = partsToDraft([
      { type: 'text', text: 'use @image3' },
      { type: 'image', media_type: 'image/png', data: 'AAAA' },
      { type: 'text', text: ' with @pasted2' },
      { type: 'attachment', asset_id: 'p2' as never, name: 'pasted-text-2.txt', media_type: 'text/plain', size: 10 },
      { type: 'text', text: ' @file1' },
      { type: 'attachment', asset_id: 'f' as never, name: 'notes.txt', media_type: 'text/plain', size: 7 },
      { type: 'text', text: ' @image1' },
      { type: 'media', media: { hash: 'xyz', mime: 'image/png', size: 12 } },
      { type: 'text', text: ' (@pasted1' },
      { type: 'attachment', asset_id: 'p1' as never, name: 'pasted-text.txt', media_type: 'text/plain', size: 9 },
      { type: 'text', text: ') @pasted2' },
    ])
    expect(draft.images.map(i => i.label)).toEqual(['image3', 'image1'])
    expect(draft.attachments.map(a => a.label)).toEqual(['pasted2', 'file1', 'pasted1'])
  })

  test('inline images and media become upload seeds; system parts stay out', () => {
    const draft = partsToDraft([
      { type: 'system_row', kind: 'schedule', text: 'Scheduled' },
      { type: 'text', text: 'look' },
      { type: 'image', media_type: 'image/png', data: 'AAAA' },
      { type: 'media', media: { hash: 'ab12', mime: 'image/jpeg', size: 42 } },
    ])
    expect(draft.text).toBe('look')
    expect(draft.images).toEqual([
      { kind: 'image', media_type: 'image/png', data: 'AAAA' },
      { kind: 'media', hash: 'ab12', mime: 'image/jpeg', size: 42 },
    ])
  })
})

describe('recallHistory', () => {
  test('user prompts in order, system-only prompts skipped, in-flight sends appended once', () => {
    const blocks = [
      user('m1', [{ type: 'text', text: 'first' }]),
      user('m2', [{ type: 'system_row', kind: 'coordinator_setup', text: 'Setup' }]),
      user('m3', [{ type: 'text', text: 'second' }]),
    ]
    const history = recallHistory(blocks, [
      { id: 'm3', parts: [{ type: 'text', text: 'second' }] },
      { id: 'm4', parts: [{ type: 'text', text: 'third' }] },
    ])
    expect(history.map((h) => h.draft.text)).toEqual(['first', 'second', 'third'])
  })

  test('consecutive duplicates list once and attachment-only prompts are skipped', () => {
    const attachment: ContentPart = { type: 'attachment', asset_id: 'a1' as never, name: 'log.txt', media_type: 'text/plain', size: 3 }
    const history = recallHistory([
      user('m1', [{ type: 'text', text: 'again' }]),
      user('m2', [{ type: 'text', text: 'again' }]),
      user('m3', [attachment]),
      user('m4', [{ type: 'image', media_type: 'image/png', data: 'AAAA' }]),
      user('m5', [{ type: 'text', text: 'other' }]),
      user('m6', [{ type: 'text', text: 'again' }]),
      // The same words with a different attachment are a different prompt.
      user('m7', [{ type: 'text', text: 'again @file1' }, attachment]),
      user('m8', [{ type: 'text', text: 'again @file1' }, attachment]),
    ])
    expect(history.map((h) => h.id)).toEqual(['m1', 'm5', 'm6', 'm7'])
  })
})

describe('recall walk', () => {
  const history = recallHistory([
    user('m1', [{ type: 'text', text: 'first' }]),
    user('m2', [{ type: 'text', text: 'second' }]),
  ])
  const empty = partsToDraft([])

  test('up walks older, down walks back and restores the starting draft', () => {
    const up1 = recallUp(idleRecall(), history, empty)
    expect(up1.kind).toBe('show')
    if (up1.kind !== 'show') return
    expect(up1.draft.text).toBe('second')
    const up2 = recallUp(up1.state, history, up1.draft)
    expect(up2.kind === 'show' && up2.draft.text).toBe('first')
    if (up2.kind !== 'show') return
    // ↑ on the oldest entry is consumed without moving, so the caret stays.
    expect(recallUp(up2.state, history, up2.draft).kind).toBe('stay')
    const down1 = recallDown(up2.state, history)
    expect(down1.kind === 'show' && down1.draft.text).toBe('second')
    if (down1.kind !== 'show') return
    const down2 = recallDown(down1.state, history)
    expect(down2.kind).toBe('restore')
    if (down2.kind !== 'restore') return
    expect(down2.draft.text).toBe('')
    expect(down2.state.index).toBeNull()
  })

  test('up in a non-empty composer does not start the walk; an edit ends it', () => {
    expect(recallUp(idleRecall(), history, partsToDraft([{ type: 'text', text: 'typing' }])).kind).toBe('none')
    const up = recallUp(idleRecall(), history, empty)
    if (up.kind !== 'show') throw new Error('expected show')
    expect(recallEdited(up.state, 'second').index).toBe(1)
    expect(recallEdited(up.state, 'second!').index).toBeNull()
  })

  test('attachments alone do not block the walk, and walking past the newest restores them exactly', () => {
    const current = partsToDraft([
      { type: 'attachment', asset_id: 'a9' as never, name: 'notes.txt', media_type: 'text/plain', size: 9 },
    ])
    const up = recallUp(idleRecall(), history, current)
    if (up.kind !== 'show') throw new Error('expected show')
    expect(up.draft.text).toBe('second')
    expect(up.state.saved).toEqual(current)
    const down = recallDown(up.state, history)
    if (down.kind !== 'restore') throw new Error('expected restore')
    expect(down.draft).toEqual(current)
    expect(down.draft.attachments.map((a) => a.asset_id)).toEqual(['a9'])
  })

  test('a history that shrinks mid-browse clamps to the oldest entry instead of jumping', () => {
    const longer = recallHistory([
      user('m1', [{ type: 'text', text: 'first' }]),
      user('m2', [{ type: 'text', text: 'second' }]),
      user('m3', [{ type: 'text', text: 'third' }]),
    ])
    const up = recallUp(idleRecall(), longer, empty)
    if (up.kind !== 'show') throw new Error('expected show')
    expect(up.draft.text).toBe('third')
    // A reload leaves only the two older prompts: both arrows land on the
    // oldest remaining entry, not the newest and not the saved draft.
    const shrunk = longer.slice(0, 2)
    const clampedUp = recallUp(up.state, shrunk, up.draft)
    expect(clampedUp.kind === 'show' && clampedUp.draft.text).toBe('first')
    const clampedDown = recallDown(up.state, shrunk)
    expect(clampedDown.kind === 'show' && clampedDown.draft.text).toBe('first')
    // Nothing left at all: the saved draft comes back.
    const gone = recallDown(up.state, [])
    expect(gone.kind).toBe('restore')
  })

  test('a recalled prompt restores its tokens as tokens, matching Edit on the message', () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'fix ' },
      { type: 'file_mention', path: 'src/app.ts' },
      { type: 'text', text: ' with ' },
      { type: 'skill', name: 'review', path: '/skills/review' },
      { type: 'text', text: ' for ' },
      { type: 'mention', name: 'login-task', path: 'tasks/login', display_name: 'Fix login' },
    ]
    const walk = recallHistory([user('m1', parts)])
    const up = recallUp(idleRecall(), walk, empty)
    if (up.kind !== 'show') throw new Error('expected show')
    // The same draft Edit builds from the message's parts, chips included.
    expect(up.draft).toEqual(partsToDraft(parts))
    const refs = draftReferences(up.draft.references)
    expect(buildStructuredTextParts(up.draft.text, refs.mentioned, [...refs.picked.values()], refs.threads, [], refs.mentions)).toEqual(parts)
  })
})

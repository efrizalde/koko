import { describe, expect, test } from 'bun:test'
import { createDraftStore, sidebarDraftKeys, type StoredDraft } from './drafts.ts'

function store(initial: [string, StoredDraft<string>][] = []) {
  let saved: [string, StoredDraft<string>][] = initial
  const drafts = createDraftStore<string>(() => saved, (entries) => { saved = entries })
  return { drafts, saved: () => saved }
}

describe('composer drafts', () => {
  test('text typed before a card replaced the composer is there when the next composer mounts', () => {
    const { drafts } = store()
    drafts.keep('pane:thread:1', 'half a sentence', ['a.png'])
    expect(drafts.get('pane:thread:1')).toEqual({ text: 'half a sentence', attachments: ['a.png'] })
  })

  test('an empty composer forgets its key; a sent draft is dropped', () => {
    const { drafts, saved } = store()
    drafts.keep('k', 'hello', [])
    drafts.keep('k', '', [])
    expect(drafts.get('k')).toBeUndefined()
    drafts.keep('k', 'again', [])
    drafts.drop('k', true)
    expect(drafts.get('k')).toBeUndefined()
    expect(saved()).toEqual([])
  })

  test('drafts are written out and read back, and a changed environment reloads them', () => {
    const { drafts, saved } = store()
    drafts.keep('k', 'kept', [])
    expect(saved()).toEqual([['k', { text: 'kept', attachments: [] }]])
    const other = createDraftStore<string>(() => saved(), () => {})
    expect(other.get('k')?.text).toBe('kept')
    drafts.drop('k')
    drafts.reload()
    expect(drafts.get('k')?.text).toBe('kept')
  })

  test('a pasted image in a draft survives an app restart on the same machine', () => {
    // The composer's attachment shape: a pasted image carries its bytes as a data URI path and its uploaded asset id,
    // both plain JSON in the saved draft, so a fresh store over the same saved entries restores it whole.
    interface Attachment { id: string; name: string; media_type: string; size: number; label: string; path: string; hash?: string; borrowed?: boolean }
    let saved: [string, StoredDraft<Attachment>][] = []
    const before = createDraftStore<Attachment>(() => saved, (entries) => { saved = JSON.parse(JSON.stringify(entries)) as typeof saved })
    const image: Attachment = { id: 'asset-1', name: 'clipboard.png', media_type: 'image/png', size: 3, label: 'image1', path: 'data:image/png;base64,AQID', hash: 'abc', borrowed: true }
    before.keep('pane:thread:1', 'look at this', [image])
    const afterRestart = createDraftStore<Attachment>(() => saved, () => {})
    expect(afterRestart.get('pane:thread:1')).toEqual({ text: 'look at this', attachments: [image] })
  })

  test('a late send drops only its own draft instance, never one typed meanwhile', () => {
    const { drafts } = store()
    drafts.keep('pane:project:1', 'sent words', ['a.png'])
    const sent = drafts.token('pane:project:1')
    // The reader switches away, comes back and types a new draft under the same key.
    drafts.keep('pane:project:1', 'new draft', ['b.png'])
    expect(drafts.drop('pane:project:1', true, sent)).toBe(false)
    expect(drafts.get('pane:project:1')).toEqual({ text: 'new draft', attachments: ['b.png'] })
    // The same draft, untouched (a remount re-keeps identical content), still drops.
    const current = drafts.token('pane:project:1')
    drafts.keep('pane:project:1', 'new draft', ['b.png'])
    expect(drafts.drop('pane:project:1', true, current)).toBe(true)
    expect(drafts.get('pane:project:1')).toBeUndefined()
  })

  test('the queued follow-up a draft edits survives a restart with its text, attachments and quotes', () => {
    let saved: [string, StoredDraft<string>][] = []
    const before = createDraftStore<string>(() => saved, (entries) => { saved = JSON.parse(JSON.stringify(entries)) as typeof saved })
    const quote = { id: 'quote-1', text: 'earlier words', role: 'assistant' as const, truncated: false, sourceThreadId: 'thread-1', sourceSeq: 3, comment: '' }
    before.keep('pane:thread:1', 'edited words @file1', ['a.png'], [quote], { id: 'q1', fingerprint: 'abc-3' })
    const afterRestart = createDraftStore<string>(() => saved, () => {})
    expect(afterRestart.get('pane:thread:1')).toEqual({
      text: 'edited words @file1',
      attachments: ['a.png'],
      quotes: [quote],
      queuedEdit: { id: 'q1', fingerprint: 'abc-3' },
    })
    // Removing the attachment during the edit stays removed after a restart; the edit itself stays.
    before.keep('pane:thread:1', 'edited words', [], [quote], { id: 'q1', fingerprint: 'abc-3' })
    const afterRemoval = createDraftStore<string>(() => saved, () => {})
    expect(afterRemoval.get('pane:thread:1')?.attachments).toEqual([])
    expect(afterRemoval.get('pane:thread:1')?.queuedEdit).toEqual({ id: 'q1', fingerprint: 'abc-3' })
  })

  test('cancelling or clearing forgets the remembered edit, and a later draft never inherits it', () => {
    const { drafts } = store()
    drafts.keep('k', 'edited words', [], [], { id: 'q1', fingerprint: 'abc-3' })
    // Cancel: the same text kept without the edit is a plain draft from there.
    drafts.keep('k', 'edited words', [])
    expect(drafts.get('k')).toEqual({ text: 'edited words', attachments: [] })
    drafts.keep('k', 'edited words', [], [], { id: 'q1', fingerprint: 'abc-3' })
    // Clearing the draft forgets the key whole, edit included.
    drafts.keep('k', '', [])
    expect(drafts.get('k')).toBeUndefined()
    drafts.keep('k', 'typed after', [])
    expect(drafts.get('k')?.queuedEdit).toBeUndefined()
  })

  test('an edit-only change is a new draft instance for the send token', () => {
    const { drafts } = store()
    drafts.keep('k', 'same words', [])
    const plain = drafts.token('k')
    drafts.keep('k', 'same words', [], [], { id: 'q1', fingerprint: 'abc-3' })
    expect(drafts.token('k')).not.toBe(plain)
    expect(drafts.drop('k', true, plain)).toBe(false)
  })

  test('typing into an existing draft does not re-announce its sidebar key', () => {
    const listed: Record<string, true>[] = []
    const drafts = createDraftStore<string>(() => [], () => {}, 0, (keys) => listed.push(sidebarDraftKeys(keys)))
    drafts.keep('main:thread:thread-1', 'a', [])
    drafts.keep('main:thread:thread-1', 'ab', [])
    drafts.keep('main:thread:thread-1', 'abc', [])
    expect(listed).toEqual([{ 'thread:thread-1': true }])
    drafts.drop('main:thread:thread-1')
    expect(listed).toEqual([{ 'thread:thread-1': true }, {}])
    drafts.drop('main:thread:thread-1')
    expect(listed).toHaveLength(2)
  })

  test('only the newest hundred are written out', () => {
    const { drafts, saved } = store()
    for (let i = 0; i < 105; i++) drafts.keep(`k${i}`, `t${i}`, [])
    expect(saved().length).toBe(100)
    expect(saved()[0]![0]).toBe('k5')
  })

  test('debounced keep keeps reads immediate, coalesces disk saves, and flushes on drop or persist', async () => {
    let writes = 0
    let saved: [string, StoredDraft<string>][] = []
    const drafts = createDraftStore<string>(() => saved, (entries) => { writes++; saved = entries }, 25)
    for (let i = 1; i <= 10; i++) drafts.keep('pane:1', `typing-${i}`, [])
    expect(drafts.get('pane:1')?.text).toBe('typing-10')
    expect(writes).toBe(0)
    await new Promise((r) => setTimeout(r, 45))
    expect(writes).toBe(1)
    expect(saved).toEqual([['pane:1', { text: 'typing-10', attachments: [] }]])
    drafts.keep('pane:1', 'typing-again', [])
    drafts.drop('pane:1', true)
    expect(writes).toBe(2)
    expect(saved).toEqual([])
  })

  test('sidebar marks derive from the stored keys, pane prefix and all', () => {
    expect(sidebarDraftKeys([
      'main:project:proj-1',
      'main:project:free',
      'pane-2:thread:thread-1',
      'main:coordinator:proj-2',
      'main:task:task-1',
    ])).toEqual({
      'project:proj-1:main': true,
      'free:main': true,
      'thread:thread-1': true,
      'project:proj-2:main': true,
    })
  })

  test('a draft interrupted mid-send is listed again after a reload, and leaves once sent', () => {
    let saved: [string, StoredDraft<string>][] = []
    const listed: Record<string, true>[] = []
    const before = createDraftStore<string>(
      () => saved,
      (entries) => { saved = JSON.parse(JSON.stringify(entries)) as typeof saved },
      0,
      (keys) => listed.push(sidebarDraftKeys(keys)),
    )
    before.keep('main:project:proj-1', 'look at this', ['big.png'])
    expect(listed.at(-1)).toEqual({ 'project:proj-1:main': true })
    // The send retains the draft while its create waits on the upload: the composer
    // lets go, but it stays persisted and listed, and a later write for another
    // draft cannot erase the persisted copy.
    const sent = before.token('main:project:proj-1')
    expect(before.retain('main:project:proj-1', sent)).toBe(true)
    expect(before.get('main:project:proj-1')).toBeUndefined()
    expect(listed.at(-1)).toEqual({ 'project:proj-1:main': true })
    before.keep('main:thread:other', 'typed meanwhile', [])
    before.drop('main:project:proj-1', false, sent)
    expect(saved).toContainEqual(['main:project:proj-1', { text: 'look at this', attachments: ['big.png'] }])
    const afterReload = createDraftStore<string>(() => saved, () => {})
    expect(afterReload.get('main:project:proj-1')).toEqual({ text: 'look at this', attachments: ['big.png'] })
    expect(sidebarDraftKeys(afterReload.keys())).toEqual({ 'project:proj-1:main': true, 'thread:other': true })
    // A completed send drops with a flush: no duplicate draft survives it.
    expect(before.drop('main:project:proj-1', true, sent)).toBe(true)
    expect(saved).toEqual([['main:thread:other', { text: 'typed meanwhile', attachments: [] }]])
    expect(listed.at(-1)).toEqual({ 'thread:other': true })
  })

  test('a retained draft survives the composer clearing, and a newer draft replaces it', () => {
    const { drafts, saved } = store()
    drafts.keep('main:project:proj-1', 'sent words', ['big.png'])
    const sent = drafts.token('main:project:proj-1')
    drafts.retain('main:project:proj-1', sent)
    // The composer clears because the prompt left; the retained draft stays.
    drafts.keep('main:project:proj-1', '', [])
    expect(saved()).toEqual([['main:project:proj-1', { text: 'sent words', attachments: ['big.png'] }]])
    // Typing a new draft under the same key replaces it, and the old send's
    // late dispatch drop cannot clear the new one.
    drafts.keep('main:project:proj-1', 'new draft', [])
    expect(drafts.drop('main:project:proj-1', true, sent)).toBe(false)
    expect(drafts.get('main:project:proj-1')).toEqual({ text: 'new draft', attachments: [] })
    expect(saved()).toEqual([['main:project:proj-1', { text: 'new draft', attachments: [] }]])
  })

  test('a moved thread carries its draft to the continued thread, in the same pane, once', () => {
    const { drafts, saved } = store()
    const quote = { id: 'quote-1', text: 'earlier words', role: 'assistant' as const, truncated: false, sourceThreadId: 'thread-1', sourceSeq: 3, comment: 'note', destination: { threadId: 'thread-1', machineId: 'machine-1' } }
    drafts.keep('main:thread:thread-1', 'half a thought', ['a.png'], [quote], { id: 'q1', fingerprint: 'abc-3' })
    drafts.keep('side:thread:thread-1', 'other pane words', [])
    drafts.keep('main:thread:thread-9', 'unrelated', [])
    expect(drafts.carryThread('thread-1', 'thread-2', 'machine-2')).toBe(true)
    expect(drafts.get('main:thread:thread-1')).toBeUndefined()
    // Text, attachments and the quote arrive; the queued edit stays with the old machine's queue,
    // and the quote is re-pinned so the continued composer keeps it.
    expect(drafts.get('main:thread:thread-2')).toEqual({
      text: 'half a thought',
      attachments: ['a.png'],
      quotes: [{ ...quote, destination: { threadId: 'thread-2', machineId: 'machine-2' } }],
    })
    expect(drafts.get('side:thread:thread-2')?.text).toBe('other pane words')
    expect(drafts.get('main:thread:thread-9')?.text).toBe('unrelated')
    expect(sidebarDraftKeys(drafts.keys())).toEqual({ 'thread:thread-2': true, 'thread:thread-9': true })
    // A replayed move (reconnect, list reload) finds nothing under the old id.
    expect(drafts.carryThread('thread-1', 'thread-2', 'machine-2')).toBe(false)
    expect(drafts.get('main:thread:thread-2')?.text).toBe('half a thought')
    expect(saved().map(([key]) => key).sort()).toEqual(['main:thread:thread-2', 'main:thread:thread-9', 'side:thread:thread-2'])
  })

  test('when the continued thread already has a draft, both survive the carry', () => {
    interface Attachment { id: string; name: string }
    let saved: [string, StoredDraft<Attachment>][] = []
    const drafts = createDraftStore<Attachment>(() => saved, (entries) => { saved = entries })
    const held = { id: 'quote-1', text: 'held words', role: 'user' as const, truncated: false, sourceThreadId: 'thread-2', sourceSeq: 1, comment: '' }
    const carried = { id: 'quote-2', text: 'carried words', role: 'assistant' as const, truncated: false, sourceThreadId: 'thread-1', sourceSeq: 2, comment: '' }
    drafts.keep('main:thread:thread-2', 'already typing here', [{ id: 'asset-2', name: 'b.png' }], [held], { id: 'q2', fingerprint: 'def-1' })
    drafts.keep('main:thread:thread-1', 'typed before the move', [{ id: 'asset-1', name: 'a.png' }, { id: 'asset-2', name: 'b.png' }], [carried, held])
    expect(drafts.carryThread('thread-1', 'thread-2', 'machine-2')).toBe(true)
    expect(drafts.get('main:thread:thread-2')).toEqual({
      text: 'already typing here\n\ntyped before the move',
      attachments: [{ id: 'asset-2', name: 'b.png' }, { id: 'asset-1', name: 'a.png' }],
      quotes: [held, carried],
      queuedEdit: { id: 'q2', fingerprint: 'def-1' },
    })
  })

  test('an identical re-keep and an empty mount write nothing out', () => {
    interface Attachment { id: string; path: string; stale?: boolean }
    let writes = 0
    let saved: [string, StoredDraft<Attachment>][] = []
    const drafts = createDraftStore<Attachment>(() => saved, (entries) => { writes++; saved = entries })
    const image: Attachment = { id: 'asset-1', path: 'data:image/png;base64,AQID' }
    const quote = { id: 'quote-1', text: 'earlier words', role: 'assistant' as const, truncated: false, sourceThreadId: 'thread-1', sourceSeq: 3, comment: '' }
    drafts.keep('k', 'look', [image], [quote])
    expect(writes).toBe(1)
    // The next composer mounts and re-keeps what it read back, object for object; an empty
    // composer elsewhere has nothing to forget. Neither rewrites the whole store.
    drafts.keep('k', 'look', [image], [quote])
    drafts.keep('never-typed', '', [])
    expect(writes).toBe(1)
    // The same attachment id with a changed field is a new object and still saves.
    drafts.keep('k', 'look', [{ ...image, stale: true }], [quote])
    expect(writes).toBe(2)
    expect(saved[0]?.[1].attachments[0]?.stale).toBe(true)
    // Clearing a stored draft still forgets it and writes that out.
    drafts.keep('k', '', [])
    expect(writes).toBe(3)
    expect(saved).toEqual([])
  })

  test('carrying with no draft, or to the same thread, changes nothing', () => {
    const { drafts } = store()
    drafts.keep('main:thread:thread-1', 'stay', [])
    expect(drafts.carryThread('thread-404', 'thread-2')).toBe(false)
    expect(drafts.carryThread('thread-1', 'thread-1')).toBe(false)
    expect(drafts.get('main:thread:thread-1')?.text).toBe('stay')
  })
})

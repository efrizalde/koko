// Autosave rules (#336) against a fake clock and a scripted save: the idle timer, the conflict skip, the
// one-notice-per-episode failure rule, flush, and the off switch. The daemon write itself is `saveBuffer`'s,
// already covered by the editor verify; here `save` just reports what a buffer looks like after each attempt.
import { describe, expect, test } from 'bun:test'
import { createAutosaver, normalizeAutosaveDelay, type AutosaveBufferState } from './autosave.ts'

interface FakeBuffer extends AutosaveBufferState { text: string; base: string }

function harness(options: { enabled?: boolean; delayMs?: number } = {}) {
  const buffers = new Map<string, FakeBuffer>()
  const saves: string[] = []
  const notices: { key: string; message: string }[] = []
  let now = 0
  let nextHandle = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  let enabled = options.enabled ?? true
  let delay = options.delayMs ?? 2000
  // What the next save attempt does: 'ok' writes the text, 'fail' keeps it dirty with an error, 'conflict' finds the file changed.
  let outcome: 'ok' | 'fail' | 'conflict' = 'ok'
  const autosaver = createAutosaver({
    enabled: () => enabled,
    delayMs: () => delay,
    buffer: (key) => buffers.get(key),
    dirtyKeys: () => [...buffers.entries()].filter(([, b]) => b.dirty).map(([key]) => key),
    save: async (key) => {
      saves.push(key)
      const buffer = buffers.get(key)!
      if (outcome === 'ok') { buffer.base = buffer.text; buffer.dirty = buffer.text !== buffer.base; buffer.error = null; return true }
      if (outcome === 'conflict') { buffer.conflict = { content: 'theirs', version: 'v2' }; return false }
      buffer.error = new Error('disk full')
      return false
    },
    notify: (key, error) => notices.push({ key, message: error.message }),
    setTimer: (fn, ms) => { const handle = nextHandle++; pending.set(handle, { at: now + ms, fn }); return handle },
    clearTimer: (handle) => { pending.delete(handle as number) },
  })
  const tick = async (ms: number) => {
    now += ms
    for (const [handle, timer] of [...pending.entries()].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at <= now && pending.delete(handle)) { timer.fn(); await Promise.resolve(); await Promise.resolve() }
    }
  }
  const open = (key: string, text = 'base') => buffers.set(key, { text, base: text, dirty: false, saving: false, conflict: null, error: null })
  const type = (key: string, text: string) => { const b = buffers.get(key)!; b.text = text; b.dirty = text !== b.base; autosaver.edited(key) }
  return {
    autosaver, buffers, saves, notices, tick, open, type,
    setEnabled: (next: boolean) => { enabled = next; autosaver.settingsChanged() },
    setDelay: (ms: number) => { delay = ms; autosaver.settingsChanged() },
    setOutcome: (next: typeof outcome) => { outcome = next },
  }
}

describe('autosave delay', () => {
  test('clamps to 0.5–10 s in half-second steps, defaulting to 2 s', () => {
    expect(normalizeAutosaveDelay(2000)).toBe(2000)
    expect(normalizeAutosaveDelay(100)).toBe(500)
    expect(normalizeAutosaveDelay(99_000)).toBe(10_000)
    expect(normalizeAutosaveDelay(1300)).toBe(1500)
    expect(normalizeAutosaveDelay('soon')).toBe(2000)
    expect(normalizeAutosaveDelay(undefined)).toBe(2000)
  })
})

describe('autosave scheduler', () => {
  test('an idle buffer saves once after the delay', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'edit')
    await h.tick(1999)
    expect(h.saves).toEqual([])
    await h.tick(1)
    expect(h.saves).toEqual(['a'])
    expect(h.buffers.get('a')!.dirty).toBe(false)
    await h.tick(10_000)
    expect(h.saves).toEqual(['a']) // no second write for the same idle period
  })

  test('each edit restarts the wait', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'one')
    await h.tick(1500)
    h.type('a', 'one two')
    await h.tick(1500)
    expect(h.saves).toEqual([])
    await h.tick(500)
    expect(h.saves).toEqual(['a'])
  })

  test('returning the text to the on-disk content cancels the save', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'edit')
    await h.tick(1000)
    h.type('a', 'base')
    expect(h.autosaver.scheduled('a')).toBe(false)
    await h.tick(10_000)
    expect(h.saves).toEqual([])
  })

  test('a conflicted buffer is never autosaved; Keep mine re-arms it', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'mine')
    h.buffers.get('a')!.conflict = { content: 'theirs', version: 'v2' }
    h.autosaver.stateChanged('a')
    await h.tick(10_000)
    expect(h.saves).toEqual([])
    // Keep mine: conflict cleared, edits stay dirty against the new base.
    const buffer = h.buffers.get('a')!
    buffer.base = 'theirs'; buffer.conflict = null; buffer.dirty = true
    h.autosaver.stateChanged('a')
    await h.tick(2000)
    expect(h.saves).toEqual(['a'])
    expect(buffer.base).toBe('mine')
  })

  test('a buffer whose file the checkout deleted is never autosaved over the move (#591)', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'mine')
    h.buffers.get('a')!.gone = true
    h.autosaver.stateChanged('a')
    await h.tick(10_000)
    expect(h.saves).toEqual([])
    expect(h.buffers.get('a')!.dirty).toBe(true)
    // The file returns with the same base: gone clears and the pending edits save again.
    h.buffers.get('a')!.gone = false
    h.autosaver.stateChanged('a')
    await h.tick(2000)
    expect(h.saves).toEqual(['a'])
  })

  test('a save that meets a changed file becomes the conflict state, with no failure notice', async () => {
    const h = harness()
    h.setOutcome('conflict')
    h.open('a'); h.type('a', 'mine')
    await h.tick(2000)
    expect(h.saves).toEqual(['a'])
    expect(h.buffers.get('a')!.conflict).not.toBeNull()
    expect(h.notices).toEqual([])
    await h.tick(10_000)
    expect(h.saves).toEqual(['a']) // waits for Reload / Keep mine
  })

  test('a failed autosave keeps the draft, notices once per episode, and retries on the next edit', async () => {
    const h = harness()
    h.setOutcome('fail')
    h.open('a'); h.type('a', 'edit')
    await h.tick(2000)
    expect(h.saves).toEqual(['a'])
    expect(h.buffers.get('a')!.dirty).toBe(true)
    expect(h.notices).toEqual([{ key: 'a', message: 'disk full' }])
    await h.tick(10_000)
    expect(h.saves).toEqual(['a']) // no retry loop without an edit
    h.type('a', 'edit more')
    await h.tick(2000)
    expect(h.saves).toEqual(['a', 'a']) // the next edit retries
    expect(h.notices).toHaveLength(1) // still one notice for the episode
    h.setOutcome('ok')
    h.type('a', 'edit more!')
    await h.tick(2000)
    expect(h.saves).toEqual(['a', 'a', 'a'])
    expect(h.buffers.get('a')!.dirty).toBe(false)
    // The episode ended at the successful save: a later failure notices again.
    h.setOutcome('fail')
    h.type('a', 'again')
    await h.tick(2000)
    expect(h.notices).toHaveLength(2)
  })

  test('typing during a save waits its own idle span', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'one')
    const buffer = h.buffers.get('a')!
    buffer.saving = true
    await h.tick(2000) // fires, sees the in-flight save, re-arms instead of writing over it
    expect(h.saves).toEqual([])
    buffer.saving = false; buffer.base = 'one'; buffer.dirty = false
    h.autosaver.stateChanged('a')
    await h.tick(10_000)
    expect(h.saves).toEqual([])
  })

  test('off means no writes; turning it on arms dirty buffers', async () => {
    const h = harness({ enabled: false })
    h.open('a'); h.type('a', 'edit')
    await h.tick(10_000)
    expect(h.saves).toEqual([])
    h.setEnabled(true)
    await h.tick(2000)
    expect(h.saves).toEqual(['a'])
    h.type('a', 'more')
    h.setEnabled(false)
    await h.tick(10_000)
    expect(h.saves).toEqual(['a'])
  })

  test('flush saves at once, skips conflicted buffers, and can stay silent', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'edit')
    h.open('b'); h.type('b', 'mine')
    h.buffers.get('b')!.conflict = { content: 'theirs', version: 'v2' }
    await h.autosaver.flush()
    expect(h.saves).toEqual(['a'])
    expect(h.buffers.get('b')!.dirty).toBe(true)
    h.setOutcome('fail')
    h.type('a', 'again')
    await h.autosaver.flush(['a'], false)
    expect(h.saves).toEqual(['a', 'a'])
    expect(h.notices).toEqual([]) // the close dialog is the notice there
    await h.autosaver.flush(['a'])
    expect(h.notices).toHaveLength(1)
  })

  test('a discarded buffer is forgotten', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'edit')
    h.buffers.delete('a')
    h.autosaver.stateChanged('a')
    await h.tick(10_000)
    expect(h.saves).toEqual([])
  })

  test('changing the delay re-arms pending saves', async () => {
    const h = harness()
    h.open('a'); h.type('a', 'edit')
    await h.tick(1500)
    h.setDelay(5000)
    await h.tick(2000)
    expect(h.saves).toEqual([])
    await h.tick(3000)
    expect(h.saves).toEqual(['a'])
  })
})

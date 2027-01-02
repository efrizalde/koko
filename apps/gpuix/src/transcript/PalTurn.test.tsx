import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { groupTurns, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import { setPalsState, getPals } from '../pals/store.ts'
import { ThemeProvider } from '../ui.tsx'
import { Turn } from './Turn.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

/** Everything the tree was told to paint, as one string. */
function painted(node: React.ReactNode) {
  const writes: string[] = []
  const root = createRoot({
    applyBatch(json: string) { writes.push(json); return [] },
    addLayoutObserver() { return 1 }, removeLayoutObserver() {}, setWindowKeyEvents() {}, setWindowSelectionChange() {}, focusElement() {},
  })
  flushSync(() => root.render(node))
  const out = writes.join('')
  flushSync(() => root.unmount())
  return out
}

test('a calm Pal turn still shows the messages sent into it, running and settled', () => {
  const before = getPals().pals
  setPalsState({ pals: [{ id: 'pal', profile: { name: 'Vega' }, canonical_thread_id: 'pal-thread', thread_ids: ['pal-thread'] }] as never })
  const at = new Date().toISOString()
  const user = (id: string, text: string, seq: number, steered?: boolean) => ({ kind: 'user', id, turnId: 'turn', at, seq, steered, message: { parts: [{ type: 'text', text }] } }) as Block
  const blocks = [user('first', 'opening request', 1), user('second', 'sent while busy', 2, true)]
  const end = { kind: 'turn_end', id: 'end', turnId: 'turn', at, seq: 3, stopReason: 'completed', usage: {}, costUsd: null, durationMs: 1 } as unknown as Block
  try {
    for (const running of [true, false]) {
      const [group] = groupTurns(running ? blocks : [...blocks, end])
      const tree = painted(<ThemeProvider><Turn group={group!} threadId="pal-thread" isLast threadRunning={running} /></ThemeProvider>)
      expect(tree).toContain('opening request')
      expect(tree).toContain('sent while busy')
      expect(tree).not.toContain('Steered')
      const regular = painted(<ThemeProvider><Turn group={group!} threadId="regular" isLast threadRunning={running} /></ThemeProvider>)
      expect(regular).toContain('Steered')
    }
  } finally {
    setPalsState({ pals: before })
  }
})

// A Pal's conversation wears the Pal's avatar in the tab strip; every other tab keeps its harness logo.
import { afterAll, describe, expect, test } from 'bun:test'
import type { Pal, Thread } from '../../../../packages/koko-client/src/types.ts'
import type { TabsItem } from '../kit/Tabs.tsx'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { setNav } from '../nav/store.ts'
import { setPalsState } from '../pals/store.ts'
import { setMachinePals } from '../pals/transfer/remote.ts'
import { ThemeProvider } from '../ui.tsx'
import { useTabItems } from './Strip.tsx'
import type { Tab } from './model.ts'

const pal = (id: string, threads: string[]) => ({ id, canonical_thread_id: threads[0], thread_ids: threads, profile: { name: id, avatar: { kind: 'emoji', emoji: '🌱' } } }) as unknown as Pal
const thread = (id: string) => ({ id, title: id, status: 'idle', provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread

afterAll(() => {
  setPalsState({ pals: [] })
  setMachinePals('studio', [])
  setNav({ children: {} })
})

function items(threadId: string, tabs: Tab[]): TabsItem[] {
  let out: TabsItem[] = []
  const Probe = () => { out = useTabItems(threadId, tabs, null); return null }
  const view = harness()
  view.render(<ThemeProvider><Probe /></ThemeProvider>)
  return out
}

describe('Pal tabs', () => {
  setPalsState({ supported: true, pals: [pal('riri', ['main', 'history'])] })
  setMachinePals('studio', [pal('scout', ['far'])])
  setNav({ children: Object.fromEntries(['main', 'history', 'far', 'plain'].map((id) => [id, thread(id)])) })
  const glyph = (item: TabsItem) => (item.iconNode as { props?: { pal: Pal; machineId?: string } } | undefined)?.props

  test('the chat tab of a main or history conversation shows the Pal', () => {
    for (const id of ['main', 'history']) {
      const [chat] = items(id, [{ kind: 'chat' }])
      expect(chat!.mark).toBeUndefined()
      expect(glyph(chat!)?.pal.id).toBe('riri')
    }
  })

  test('a Pal on another computer is read from that computer', () => {
    const [chat] = items('far', [{ kind: 'chat' }])
    expect(glyph(chat!)).toMatchObject({ machineId: 'studio', pal: { id: 'scout' } })
  })

  test('a Pal thread opened as a tab shows the Pal, other tabs are unchanged', () => {
    const [chat, opened] = items('plain', [{ kind: 'chat' }, { kind: 'thread', id: 'history' }])
    expect(chat!.mark).toBe('claude-code')
    expect(chat!.iconNode).toBeUndefined()
    expect(glyph(opened!)?.pal.id).toBe('riri')
  })
})

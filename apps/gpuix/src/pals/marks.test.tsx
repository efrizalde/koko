import { expect, test } from 'bun:test'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { getNav, setNav } from '../nav/store.ts'
import { getState, set } from '../state.ts'
import { ThemeProvider } from '../ui.tsx'
import { PalSectionMark, usePalsMark } from './marks.tsx'

const pal = (id: string, patch: Partial<Pal> = {}): Pal => ({
  id,
  status: 'active',
  canonical_thread_id: `thread-${id}`,
  thread_ids: [`thread-${id}`],
  ...patch,
} as Pal)

function Probe({ pals }: { pals: Pal[] }) {
  const mark = usePalsMark(pals)
  return <div testId="probe" aria-label={mark}><PalSectionMark mark={mark} /></div>
}

test('the folded Pals summary keeps the row priority and leaves paused out', () => {
  const h = harness()
  const navBefore = getNav()
  const threadsBefore = getState().threads
  const pals = [pal('milo', { status: 'error' }), pal('scout'), pal('juno', { status: 'paused' })]
  const mark = () => h.props(h.find('probe')!)['aria-label']
  try {
    set({ threads: [] })
    setNav({ pending: {}, activity: {}, unread: { 'thread-scout': true } })
    h.render(<ThemeProvider><Probe pals={pals} /></ThemeProvider>)
    // A problem beats unread and paused, and the glyph carries its words.
    expect(mark()).toBe('error')
    expect(h.props(h.find('pals-collapsed-mark')!)['aria-label']).toBe('Needs attention')
    // Waiting beats the problem.
    setNav({ pending: { 'thread-scout': { child: 'approval' } } })
    h.render(<ThemeProvider><Probe pals={pals} /></ThemeProvider>)
    expect(mark()).toBe('waiting')
    // Paused alone asks for nothing, so the folded header stays quiet.
    setNav({ pending: {}, unread: {} })
    h.render(<ThemeProvider><Probe pals={[pal('juno', { status: 'paused' })]} /></ThemeProvider>)
    expect(mark()).toBe('none')
    expect(h.find('pals-collapsed-mark')).toBeUndefined()
  } finally {
    h.close()
    set({ threads: threadsBefore })
    setNav({ pending: navBefore.pending, activity: navBefore.activity, unread: navBefore.unread })
  }
})

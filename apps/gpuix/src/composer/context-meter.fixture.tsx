// Context meter states for screenshot checks: normal, near the auto-compact
// mark, unknown after compaction, and cleared. Hover or press the ring for the popover.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { emptyThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { Settings, Thread } from '../../../../packages/koko-client/src/types.ts'
import { patch } from './store.ts'
import { StatusGlyph } from './StatusGlyph.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { set } from '../state.ts'
import { Button } from '../kit/Button.tsx'
import { ThemeProvider, useTheme } from '../ui.tsx'

const thread = { id: 'thread', title: 'Meter check', project_id: 'proj', provider: { kind: 'claude-code', instance: 'default' }, status: 'idle', permission_mode: 'supervised', created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z' } as Thread
patch({ settings: { providers: { 'claude-code': { env: {} } }, compaction: { idle: 'when_you_return', auto_compact_tokens: { 'claude-code': 200_000 } } } as unknown as Settings })

const states = {
  normal: { providerUsage: { context: { used_tokens: 64_000, window_tokens: 1_000_000 } } },
  near: { providerUsage: { context: { used_tokens: 190_000, window_tokens: 1_000_000 } } },
  unknown: { providerUsage: { limits: [{ name: '5 hours', used_percent: 38, window_minutes: 300, resets_at: null }] }, contextMeter: 'unknown' as const },
  cleared: { providerUsage: undefined, contextMeter: 'cleared' as const },
}
const show = (name: keyof typeof states) => set({ status: 'open', threads: [thread], selectedId: thread.id, open: { ...emptyThreadState(), loaded: true, thread, ...states[name] } })
show('near')

function Fixture() {
  const t = useTheme()
  return <div testId="context-meter-ready" style={{ display: 'flex', flexDirection: 'column', gap: 16, width: '100%', height: '100%', backgroundColor: t.surface, padding: 24 }}>
    <div style={{ display: 'flex', gap: 8 }}>
      {(Object.keys(states) as (keyof typeof states)[]).map(name => <Button key={name} testId={'meter-' + name} onClick={() => show(name)}>{name}</Button>)}
    </div>
    <div style={{ display: 'flex', justifyContent: 'flex-end', paddingRight: 24 }}><StatusGlyph provider={{ kind: 'claude-code', instance: 'default' }} /></div>
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Context meter', width: 560, height: 480, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => process.exit(0))

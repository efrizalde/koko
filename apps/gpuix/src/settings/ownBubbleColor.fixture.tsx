// Dev-only fixture for Settings › Appearance › Transcript › Your message color (#270): the real row
// over a real sent bubble, so a pick can be seen where it lands. Drive it with `ownBubbleColor.shots.ts`.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { PaneProvider } from '../state.ts'
import { ThemeProvider, useTheme, Label } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { Section } from './controls.tsx'
import { OwnBubbleColorRow } from './OwnBubbleColor.tsx'
import { UserBubble } from '../transcript/bubble.tsx'
import { setOwnBubbleColor } from '../transcript/bubbleColor.ts'
import { onWindowKeyDown } from '../nav/keys.ts'

const MODES = [
  { id: 'default', hex: null },
  { id: 'blue', hex: '#7aa2f7' },
  { id: 'custom', hex: '#0169cc' },
] as const

function Fixture() {
  const t = useTheme()
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}>
    <div style={{ display: 'flex', gap: 4, padding: 10 }}>{MODES.map((mode) => <Button key={mode.id} size="sm" testId={`fixture-${mode.id}`} variant="ghost" onClick={() => setOwnBubbleColor(mode.hex)}>{mode.id}</Button>)}</div>
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flexGrow: 1 }}>
      <div style={{ display: 'flex', flexDirection: 'column', width: 760, flexShrink: 0 }}>
        <Section id="transcript" title="Transcript">
          <OwnBubbleColorRow />
        </Section>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingLeft: 40, paddingRight: 40, paddingTop: 28 }}>
          <Label color={t.text} size={14} lineHeight={22}>Here is the plan for the release notes.</Label>
          <PaneProvider id="own-bubble-fixture">
            <UserBubble id="fixture-own" at="2026-12-29T05:50:00Z" parts={[{ type: 'text', text: 'Ship it after the checks pass, then ping me.' }]} />
          </PaneProvider>
        </div>
      </div>
    </div>
  </div>
}

render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Your message color', width: 900, height: 520, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))

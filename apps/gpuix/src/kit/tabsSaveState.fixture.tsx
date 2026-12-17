// Evidence fixture for #175: one dock-style strip holding every file-tab save state at once —
// dirty dot, saving spinner, reloading spinner, saved check, clean. Driven by
// `scripts/tabs-save-state-shots.ts`; no daemon, the states are seeded here.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { T } from '../transcript/glyphs.ts'
import { Label, ThemeProvider, useTheme } from '../ui.tsx'
import { Tabs, type TabsItem } from './Tabs.tsx'

const items: TabsItem[] = [
  { key: 'dirty', label: 'draft.ts', icon: T.file, dirty: true, testId: 'tab-dirty' },
  { key: 'saving', label: 'saving.ts', icon: T.file, dirty: true, status: 'saving', testId: 'tab-saving' },
  { key: 'reloading', label: 'reload.ts', icon: T.file, status: 'reloading', testId: 'tab-reloading' },
  { key: 'saved', label: 'saved.ts', icon: T.file, status: 'saved', testId: 'tab-saved' },
  { key: 'clean', label: 'clean.ts', icon: T.file, testId: 'tab-clean' },
]

function Fixture() {
  const t = useTheme()
  return (
    <div testId="tabs-save-state" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface, padding: 24, gap: 16 }}>
      <Label color={t.text} size={16} weight={600}>Editor tabs</Label>
      <div style={{ display: 'flex', height: 46, alignItems: 'center', paddingLeft: 6, paddingRight: 6, borderRadius: 12, borderWidth: 1, borderColor: t.border, backgroundColor: t.content }}>
        <Tabs testId="tabs-save-state-strip" items={items} active="saved" gap={4} minWidth={0} overflow={false} underlineGap={8} onSelect={() => {}} onClose={() => {}} />
      </div>
      <Label color={t.textSecondary} size={12}>Unsaved dot, saving, reloading, saved check, clean — one close slot, no extra badge.</Label>
    </div>
  )
}

render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Editor tab save state verification', width: 900, height: 320, focus: false })

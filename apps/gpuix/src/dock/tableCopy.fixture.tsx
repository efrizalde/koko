// Deterministic native fixture for the table preview's cell selection and
// copy (#191): `selected` copies in memory, `failed` refuses so the inline
// problem row shows. Drive it with `tableCopy.shots.ts`.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { useState } from 'react'
import { Button } from '../kit/Button.tsx'
import { Label, ThemeProvider, useTheme } from '../ui.tsx'
import { TablePreview } from './FilePreview.tsx'

const SOURCE = [
  'name,role,count,note',
  'Ada,engineer,3,first',
  'Bo,designer,10,second',
  'Cy,engineer,2,third',
  'Dee,writer,7,fourth',
].join('\n')

function Fixture() {
  const t = useTheme()
  const [mode, setMode] = useState<'selected' | 'failed'>('selected')
  const copy = mode === 'failed'
    ? async () => { throw new Error('Copying needs xclip or xsel. Install it, then try again.') }
    : async () => {}
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}>
    <div style={{ display: 'flex', gap: 4, padding: 14 }}>
      {(['selected', 'failed'] as const).map((name) => <Button key={name} size="sm" testId={`fixture-${name}`} variant={mode === name ? 'secondary' : 'ghost'} onClick={() => setMode(name)}>{name}</Button>)}
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, marginLeft: 14, marginRight: 14, borderWidth: 0.6, borderColor: t.borderLight, borderRadius: 10, overflow: 'hidden' }}>
      <TablePreview key={mode} source={SOURCE} path="team.csv" copy={copy} />
    </div>
    <Label color={t.textTertiary} size={10} style={{ padding: 6 }}>Native fixture · copying stays in memory</Label>
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Table copy', width: 760, height: 520, focus: false })

import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { useState } from 'react'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { ScheduleReview } from './ScheduleCard.tsx'
import { sampleSchedule } from './scheduleSample.ts'

const at = new Date('2026-12-16T04:45:00Z')
const preview = { times: ['2026-12-16T04:59:00Z'] }
function Fixture() {
  const t = useTheme()
  const [edits, setEdits] = useState({})
  const [mode, setMode] = useState('default')
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', height: '100%', backgroundColor: t.surface }}>
    <div style={{ display: 'flex' }}>
      {['default', 'revised', 'edit', 'expanded', 'error', 'busy', 'narrow'].map(name =>
        <Button key={name} testId={'fixture-' + name} onClick={() => setMode(name)}>{name}</Button>)}
    </div>
    <div testId={'showing-' + mode} style={{ flexGrow: 1 }} />
    <div style={{ display: 'flex', flexDirection: 'column', alignSelf: 'center', width: mode === 'narrow' ? 440 : 700, padding: 16 }}>
      <ScheduleReview key={mode} at={at} edits={edits} setEdits={setEdits} schedule={sampleSchedule(['revised', 'narrow'].includes(mode) ? 2 : 1)}
        collapsed={false} onHide={() => {}} decide={() => {}} preview={preview}
        error={mode === 'error' ? 'The schedule changed. Review the latest proposal.' : ''}
        busy={mode === 'busy' ? 'Approving…' : ''} />
    </div>
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Schedule proposal', width: 780, height: 780, focus: false })

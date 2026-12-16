import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { useState } from 'react'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { ComposerView } from '../Composer.tsx'
import { StackedPanel } from '../transcript/Requests.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { ScheduleReview } from './ScheduleCard.tsx'
import type { InlineEdits } from './scheduleProposal.ts'
import { sampleSchedule } from './scheduleSample.ts'

const at = new Date('2026-12-16T04:45:00Z')

function Fixture() {
  const t = useTheme()
  const [edits, setEdits] = useState<InlineEdits>({})
  const preview = { times: [edits.timing?.kind === 'once' ? edits.timing.at : '2026-12-16T04:59:00Z'] }
  const [decision, setDecision] = useState('')
  const mode = process.env.SCHEDULE_MODE ?? 'default'
  const schedule = sampleSchedule(['revised', 'narrow'].includes(mode) ? 2 : 1)
  if (mode.startsWith('tiny')) {
    schedule.permission_mode = 'full-access'
    schedule.thread_policy = 'fresh_session'
    schedule.machine = { kind: 'any' }
    schedule.name = 'Review this week’s pull requests and send the release digest'
  }
  if (mode === 'narrow-wrap') schedule.prompt = schedule.prompt.replaceAll('\n', ' ')
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%', backgroundColor: t.surface, justifyContent: 'center' }}>
    <div style={{ display: 'flex', flexDirection: 'column', alignSelf: 'center', width: mode.startsWith('tiny') ? 356 : mode.startsWith('narrow') ? 440 : 700 }}>
      {decision && <div testId={decision} style={{ height: 1 }} />}
      <StackedPanel closed={false}>
        <ScheduleReview at={at} edits={edits} setEdits={setEdits} schedule={schedule}
          collapsed={false} onHide={() => {}} decide={(action, _, note) => setDecision(action + (note ? '-with-note' : '-alone'))} preview={preview}
          error={mode === 'error' ? 'The schedule changed. Review the latest proposal.' : ''}
          busy={mode === 'busy' ? 'Approving…' : ''} />
      </StackedPanel>
      <ComposerView draftKey="schedule" currentThreadId="thread" provider={schedule.provider} providers={[]} accounts={[]}
        mode="supervised" onModeChange={() => {}} catalogLoading={false} onReloadModels={async () => {}} onSend={async () => {}} />
    </div>
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, {
  title: 'Schedule proposal', width: process.env.SCHEDULE_MODE?.startsWith('tiny') ? 390 : process.env.SCHEDULE_MODE?.startsWith('narrow') ? 480 : 760, height: process.env.SCHEDULE_MODE === 'narrow-edit' ? 840 : 740, focus: false, onKeyDown: onWindowKeyDown,
})

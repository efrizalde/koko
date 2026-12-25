// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// The learning rows in a Pal's settings drawer (#248): the nightly review switch (on while memory is on), the weekly tidy switch
// (one for every Pal), the last review and Run review now.
import { useState } from 'react'
import type { Pal } from '../../../../../packages/koko-client/src/types.ts'
import { learningRunOutcome } from '../../../../../packages/koko-client/src/palLearning.ts'
import { relativeTime } from '@/lib/format'
import { Button } from '../../kit/Button.tsx'
import { Switch } from '../../kit/Switch.tsx'
import { muted } from '../../nav/overlay.tsx'
import { toastProblem } from '../../problems/toast.ts'
import { Label, useTheme } from '../../ui.tsx'
import { runPalReview, setPalLearning, usePalLearning } from './learning.ts'

function Row({ title, description, checked, disabled, onChange, testId }: { title: string; description: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void; testId: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
        <Label color={t.text} size={14} lineHeight={20} weight={500}>{title}</Label>
        <Label color={muted(t, 0.75)} size={13} lineHeight={18}>{description}</Label>
      </div>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={title} testId={testId} />
    </div>
  )
}

/** "5m ago", "just now", or "on Dec 3" for an older run. */
function when(iso: string): string {
  const value = relativeTime(iso)
  if (value === 'now') return 'just now'
  return /^\d+[mhdw]$/.test(value) ? `${value} ago` : `on ${value}`
}

export function PalLearningRows({ pal, memoryOn }: { pal: Pal; memoryOn: boolean }) {
  const t = useTheme()
  const { state, unsupported, adopt } = usePalLearning(pal.id)
  const [starting, setStarting] = useState(false)
  if (unsupported || !state) return null
  const name = pal.profile.name.trim() || 'this Pal'
  const set = async (patch: { nightly_review?: boolean; weekly_tidy?: boolean }) => {
    try {
      adopt(await setPalLearning({ pal_id: pal.id, ...patch }))
    } catch (error) {
      toastProblem(error, { action: 'change the learning settings' })
    }
  }
  const run = async () => {
    setStarting(true)
    try {
      adopt(await runPalReview(pal.id))
    } catch (error) {
      toastProblem(error, { action: `review ${name}` })
    } finally {
      setStarting(false)
    }
  }
  const last = state.last_review
  const lastLine = state.running
    ? 'Reviewing now'
    : last
      ? `Last review ${when(last.finished_at ?? last.started_at)}: ${learningRunOutcome(last)}`
      : 'No review yet'
  return (
    <div testId="pal-learning" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Row
        title="Nightly review"
        description={memoryOn ? `Overnight, ${name} goes over recent conversations and keeps what lasts in memory and skills.` : 'Turn on memory to let it review overnight.'}
        checked={memoryOn && state.nightly_review}
        disabled={!memoryOn}
        onChange={(on) => void set({ nightly_review: on })}
        testId="pal-learning-nightly"
      />
      <Row
        title="Weekly tidy"
        description="Once a week, merges repeated memories and removes outdated ones. Applies to every Pal."
        checked={state.weekly_tidy}
        onChange={(on) => void set({ weekly_tidy: on })}
        testId="pal-learning-tidy"
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
          <div testId="pal-learning-last" style={{ display: 'flex', minWidth: 0 }}><Label color={muted(t, 0.8)} size={13} lineHeight={18} truncate>{lastLine}</Label></div>
          {!state.running && last?.summary && <Label color={muted(t, 0.65)} size={12} lineHeight={17}>{last.summary}</Label>}
        </div>
        <Button size="sm" variant="secondary" busy={starting} disabled={!memoryOn || state.running || pal.status !== 'active'} testId="pal-learning-run" onClick={() => void run()}>Run review now</Button>
      </div>
    </div>
  )
}

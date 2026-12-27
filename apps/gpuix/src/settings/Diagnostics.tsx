// Settings → Agents → Diagnostics: provider event types Koko does not map yet, captured on this
// machine as bounded, redacted samples instead of being dropped silently, plus any live session
// whose event pump is losing output (#149). Nothing here leaves the computer on its own; samples
// join a problem report only when the person adds them in its review sheet. Entries expire after
// 48 hours without a repeat, and Clear drops them now; pump rows are live state, not clearable.
import { useState } from 'react'
import { Button } from '../kit/Button.tsx'
import { toastProblem } from '../problems/toast.ts'
import { getClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section } from './controls.tsx'
import { diagnosticsSpoken, NOTHING_CAPTURED, pumpDescription, pumpNeedsRow, pumpStateLabel } from './diagnosticsModel.ts'
import { useResource } from './resource.ts'
import { InlineSkeleton } from './skeletons.tsx'

function lastSeen(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

function lastAt(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export function DiagnosticsSection() {
  const t = useTheme()
  const resource = useResource('diagnostics.unrecognized', {})
  const [clearing, setClearing] = useState(false)
  const entries = resource.data?.entries ?? []
  // Only pumps with something to report earn a row: a healthy session saving
  // normally is the absence of a problem, not a status to restate. Queue loss
  // counts even while the pump stays healthy, because those updates never
  // reached it. A recovered pump keeps its row while it lives, so the
  // forensic counts stay visible.
  const pumps = (resource.data?.pumps ?? []).filter(pumpNeedsRow)
  // An older daemon does not know the method; the section simply does not exist there.
  if (resource.error && !resource.data) return null
  const clear = async () => {
    setClearing(true)
    try {
      await getClient()?.call('diagnostics.clear', {})
      resource.refresh()
    } catch (error) {
      toastProblem(error, { action: 'clear diagnostics' })
    } finally {
      setClearing(false)
    }
  }
  return (
    <>
      <div testId="diagnostics-announcer" role="status" aria-live="polite" aria-label={diagnosticsSpoken({ entries: resource.data ? entries.length : null, pumps: pumps.length, loading: resource.loading, clearing })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Section title="Diagnostics">
      <Row
        title="Unrecognized provider events"
        description={
          !resource.data && resource.loading
            ? <InlineSkeleton width={280} height={13} label="Loading diagnostics" />
            : entries.length
              ? 'Event types from installed harnesses that Koko does not map yet. Samples are redacted before they are stored, stay on this computer, and expire after 48 hours.'
              : `When a harness sends an event type Koko does not map yet, a bounded, redacted sample is kept here instead of being dropped silently. ${NOTHING_CAPTURED}`
        }
      >
        {entries.length > 0 && (
          <Button testId="diagnostics-clear" variant="ghost" size="sm" disabled={clearing} onClick={() => void clear()}>
            Clear
          </Button>
        )}
      </Row>
      {pumps.length > 0 && (
        <Row
          title="Agent output saving"
          description="Some agent output was lost in these sessions. They keep running."
        />
      )}
      {pumps.map((pump) => (
        <Row
          key={pump.thread_id}
          testId={`diagnostics-pump-${pump.thread_id}`}
          title={pump.thread_title || 'Agent session'}
          description={`${pumpDescription(pump)}${pump.last_quarantined_at ? ` · last ${lastAt(pump.last_quarantined_at)}` : ''}`}
        >
          <Label color={pump.state === 'degraded' ? t.warning : t.textSecondary} size={12}>
            {pumpStateLabel(pump)}
          </Label>
        </Row>
      ))}
      {entries.map((entry) => (
        <Row
          key={`${entry.harness}:${entry.native_type}`}
          testId={`diagnostics-entry-${entry.harness}-${entry.native_type}`}
          title={entry.native_type}
          description={`${entry.harness} · ${entry.count} seen · last ${lastSeen(entry.last_seen)}`}
        >
          <Label color={t.textSecondary} size={12}>
            {`${entry.samples?.length ?? 0} sample${(entry.samples?.length ?? 0) === 1 ? '' : 's'}`}
          </Label>
        </Row>
      ))}
      </Section>
    </>
  )
}

// A job's log (ADE-97), read a page at a time: the window holds at most `LOG_WINDOW` lines and "Show earlier lines" / "Show
// later lines" read the next page, trimming the far end. A failed job opens a few lines before its last error, the cause above it a click away. Lines are monospace in virtual
// rows; GitHub's group markers become headings and ANSI colours map to tones, so no escape code is ever drawn.
import { asError } from '../../../../../packages/koko-client/src/problem.ts'
import { useEffect, useMemo, useState } from 'react'
import { ACTIVE_REFRESH_MS, isBitbucketRun, isGitLabRun, isPipelineRun, joinPage, runProvider, LOG_PAGE, nextRead, openingOffset, parseLogLine, runBucket, runWord, windowFrom, type ActionsRepo, type LogTone, type LogWindow } from '../../../../../packages/koko-client/src/actions.ts'
import { duration, headlineStep, seconds } from '../../../../../packages/koko-client/src/actionsPipeline.ts'
import type { WorkflowJob, WorkflowRun } from '../../../../../packages/koko-client/src/types.ts'
import { AgentAction } from '../../kit/AgentAction.tsx'
import { Icon } from '../../icons.tsx'
import { Button } from '../../kit/Button.tsx'
import { IconButton } from '../../kit/IconButton.tsx'
import { toneColor } from '../../kit/tone.ts'
import { N } from '../../nav/glyphs.ts'
import { useApp } from '../../state.ts'
import { FONT_MONO, type Theme } from '../../theme.ts'
import { Label, useTheme } from '../../ui.tsx'
import { column, row } from '../../usage/controls.tsx'
import { prCall } from '../client.ts'
import { openUrl, PrLoading, Problem } from '../PrStates.tsx'
import { FixPopover } from './FixPopover.tsx'
import { A } from '../../motion/actionGlyphs.ts'

const CLOCK = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>`

function toneInk(t: Theme, tone: LogTone): string {
  switch (tone) {
    case 'error': return toneColor(t, 'danger')
    case 'warning': return toneColor(t, 'warning')
    case 'success': return toneColor(t, 'success')
    case 'info': case 'command': return toneColor(t, 'info')
    case 'muted': return t.textTertiary
    default: return t.text
  }
}

export function JobLog({ target, run, job, visible, onRerun, rerunBusy }: { target: ActionsRepo; run: WorkflowRun; job: WorkflowJob; visible: boolean; onRerun: () => void; rerunBusy: boolean }) {
  const t = useTheme()
  const connected = useApp(s => s.status === 'open')
  const member = target.repo ? { repo: target.repo } : {}
  const done = job.status === 'completed'
  const failed = done && runBucket(job) === 'failed'
  const gitlab = isGitLabRun(run)
  const bitbucket = isBitbucketRun(run)
  const pipeline = isPipelineRun(run)
  const provider = runProvider(run)
  const external = !!job.external_url
  const live = pipeline && !job.trigger && !external && (job.status === 'in_progress' || job.status === 'canceling')
  const canRead = !job.trigger && !external && (live || (done && (!pipeline || !!job.started_at || failed || job.conclusion === 'success')))
  const canLoad = canRead && (!live || visible)
  const canRetry = done && !external && (!pipeline || (!job.trigger && job.conclusion !== 'skipped'))
  const [window, setWindow] = useState<LogWindow | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [paging, setPaging] = useState<'earlier' | 'later' | null>(null)
  const [fixOpen, setFixOpen] = useState(false)
  const [fixBusy, setFixBusy] = useState(false)
  const [revision, retry] = useState(0)
  // The first read learns the length and the errors; a failure then opens on its last error.
  useEffect(() => {
    if (!canLoad || !connected) return
    let canceled = false
    const read = (offset: number) => prCall(target.projectId, 'github.actions.log', { project_id: target.projectId, ...member, job_id: job.id, run_id: run.id, offset, limit: LOG_PAGE })
    void read(0).then(async first => {
      const start = live ? Math.max(0, first.total_lines - LOG_PAGE) : openingOffset(first.total_lines, first.error_lines ?? [], failed)
      const page = start > 0 ? await read(start) : first
      if (!canceled) { setWindow(windowFrom(page)); setError(null) }
    }).catch(e => { if (!canceled) setError(asError(e)) })
    return () => { canceled = true }
  }, [job.id, canLoad, done, live, connected, revision])
  useEffect(() => {
    if (!live || !visible || !connected || !window || paging) return
    let canceled = false
    let timer: ReturnType<typeof setTimeout>
    const end = window.offset + window.lines.length
    const follow = end >= window.total
    const poll = () => {
      void prCall(target.projectId, 'github.actions.log', { project_id: target.projectId, ...member, job_id: job.id, run_id: run.id, offset: end, limit: LOG_PAGE }).then(result => {
        if (canceled) return
        setError(null)
        if (result.available && result.total_lines > window.total) {
          setWindow(current => current !== window ? current : follow ? joinPage(window, result, 'later') : { ...window, total: result.total_lines })
        }
      }, e => { if (!canceled) setError(asError(e)) })
        .finally(() => { if (!canceled) timer = setTimeout(poll, ACTIVE_REFRESH_MS) })
    }
    timer = setTimeout(poll, ACTIVE_REFRESH_MS)
    return () => { canceled = true; clearTimeout(timer) }
  }, [job.id, live, visible, connected, window, paging])
  const page = (direction: 'earlier' | 'later') => {
    const next = window && nextRead(window, direction)
    if (!next || paging) return
    setPaging(direction)
    void prCall(target.projectId, 'github.actions.log', { project_id: target.projectId, ...member, job_id: job.id, run_id: run.id, ...next }).then(result => {
      setWindow(w => w ? joinPage(w, result, direction) : windowFrom(result)); setPaging(null)
    }, e => { setError(asError(e)); setPaging(null) })
  }
  const lines = useMemo(() => window ? window.lines.map((raw, i) => ({ n: window.offset + i, ...parseLogLine(raw) })).filter(l => !l.hidden) : [], [window])
  const digits = (window ? window.offset + window.lines.length : 1).toLocaleString('en-US').length
  // The header names the step that matters (the failed one, else the longest) and how it went.
  const step = headlineStep(job)
  const took = step ? seconds(step.started_at, step.completed_at) : job.completed_at ? seconds(job.started_at, job.completed_at) : null
  const how = took === null ? '' : step && runBucket(step) === 'failed' ? `failed after ${duration(took)}` : duration(took)
  const danger = toneColor(t, 'danger')
  if (!pipeline && !done) return <div testId="actions-log" style={{ ...column, flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 0, alignItems: 'center', justifyContent: 'center', gap: 10, padding: 24 }}>
    <Icon source={CLOCK} size={24} color={t.textSecondary} />
    <Label color={t.text} size={15} lineHeight={20} weight={600}>{job.status === 'in_progress' ? 'The log arrives when this job finishes' : 'This job is waiting for a runner'}</Label>
    <Label color={t.textSecondary} size={13} lineHeight={20} style={{ maxWidth: 400, textAlign: 'center' }}>GitHub publishes a job’s log once it ends. The step list keeps time until then, and the log opens here on its own.</Label>
    {job.url && <Button size="sm" icon={A.openLiveLog} motion="openLiveLog" testId="actions-log-live" style={{ marginTop: 4 }} onClick={() => openUrl(job.url)}>Open live log on GitHub</Button>}
  </div>
  return <div testId="actions-log" style={{ ...column, flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 0 }}>
    <div style={{ ...row, gap: 8, minHeight: 44, flexShrink: 0, paddingLeft: 20, paddingRight: 10 }}>
      <div testId="actions-log-step" style={{ display: 'flex', flexShrink: 1, minWidth: 0 }}><Label color={t.text} size={14} lineHeight={20} weight={600} truncate>{step?.name ?? job.name}</Label></div>
      {pipeline && <Label color={failed ? toneColor(t, job.allow_failure ? 'warning' : 'danger') : t.textSecondary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{runWord(job)}</Label>}
      {how && <Label color={t.textSecondary} size={13} lineHeight={20} style={{ flexShrink: 0 }}>{how}</Label>}
      <div style={{ flexGrow: 1 }} />
      {failed && !job.trigger && !external && <div style={{ position: 'relative', display: 'flex' }}>
        <AgentAction testId="actions-fix" disabled={fixBusy} onClick={() => setFixOpen(!fixOpen)}>Fix with agent</AgentAction>
        {fixOpen && <FixPopover target={target} run={run} job={job} close={() => setFixOpen(false)} onBusyChange={setFixBusy} />}
      </div>}
      {canRetry && !bitbucket && <Button size="sm" variant="ghost" testId="actions-rerun-job" busy={rerunBusy} onClick={onRerun}>{gitlab ? 'Retry job' : 'Rerun job'}</Button>}
      {job.url && !external && <IconButton icon={A.openJob} motion="openJob" size="sm" label={`Open ${bitbucket ? 'step' : 'job'} on ${provider}`} onClick={() => openUrl(job.url)} />}
    </div>
    {!canRead ? <div style={{ ...column, alignItems: 'flex-start', gap: 10, padding: 20 }}>
      <Label color={t.textSecondary} size={13} lineHeight={20}>{external ? 'This job ran on an external system. Its logs live there.'
        : job.trigger ? 'This job triggers a downstream pipeline.'
        : job.status === 'pending' ? 'Waiting for a runner.'
        : job.status === 'manual' ? `Start this job manually on ${provider}.`
        : done ? (bitbucket ? 'This step has no log.' : 'This job has no trace.') : bitbucket ? 'The log will appear when the step starts.' : 'The trace will appear when the job starts.'}</Label>
      {external
        ? <Button size="sm" icon={A.openJob} motion="openJob" onClick={() => openUrl(job.external_url!)}>Open external job</Button>
        : job.downstream_url
          ? <Button size="sm" icon={A.openDownstream} motion="openDownstream" onClick={() => openUrl(job.downstream_url!)}>Open downstream pipeline</Button>
          : job.status === 'manual' && job.url && <Button size="sm" icon={A.openJob} motion="openJob" onClick={() => openUrl(job.url)}>Open job on {provider}</Button>}
    </div>
      : error && !window ? <div style={{ padding: 20 }}><Problem error={error} projectId={target.projectId} noun="this log" refresh={() => retry(n => n + 1)} /></div>
      : !window ? <div style={{ padding: 20 }}><PrLoading label="Loading log…" rows={6} /></div>
      : window.total === 0 ? <Label color={t.textSecondary} size={13} lineHeight={20} style={{ padding: 20 }}>{live ? (bitbucket ? 'Waiting for log output…' : 'Waiting for trace output…') : bitbucket ? 'No log available.' : 'No trace available.'}</Label>
      : <virtual-list testId="actions-log-lines" estimatedItemHeight={18} style={{ flexGrow: 1, minHeight: 0, paddingTop: 6, paddingBottom: 12 }}>
        {window.offset > 0 && <div key="earlier" style={{ ...row, gap: 8, paddingLeft: 16, paddingTop: 4, paddingBottom: 8 }}>
          <Button size="sm" testId="actions-log-earlier" busy={paging === 'earlier'} onClick={() => page('earlier')}>Show earlier lines</Button>
          <Label color={t.textTertiary} size={12}>{`Lines ${(window.offset + 1).toLocaleString('en-US')}–${(window.offset + window.lines.length).toLocaleString('en-US')} of ${window.total.toLocaleString('en-US')}`}</Label>
        </div>}
        {lines.map(l => <div key={l.n} testId={l.tone === 'error' ? 'actions-log-error' : undefined} style={{ display: 'flex', alignItems: 'flex-start', gap: 14, paddingLeft: 18, paddingRight: 16, borderLeftWidth: 2, borderColor: l.tone === 'error' ? danger : 'transparent', ...(l.tone === 'group' ? { paddingTop: 6 } : {}), ...(l.tone === 'error' ? { backgroundColor: t.variant === 'dark' ? 'rgba(255, 99, 99, 0.10)' : 'rgba(220, 38, 38, 0.07)' } : {}) }}>
          <Label color={l.tone === 'error' ? danger : t.textTertiary} size={11.5} lineHeight={18} font={FONT_MONO} style={{ width: digits * 7.2 + 4, flexShrink: 0, textAlign: 'right' }}>{(l.n + 1).toLocaleString('en-US')}</Label>
          <Label color={l.tone === 'group' ? t.text : toneInk(t, l.tone)} size={12} lineHeight={18} weight={l.tone === 'group' ? 600 : undefined} font={FONT_MONO} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, userSelect: 'text' }}>{l.text || ' '}</Label>
        </div>)}
        {nextRead(window, 'later') && <div key="later" style={{ ...row, paddingLeft: 16, paddingTop: 8 }}>
          <Button size="sm" testId="actions-log-later" busy={paging === 'later'} onClick={() => page('later')}>Show later lines</Button>
        </div>}
      </virtual-list>}
    {error && window && <Label color={t.red} size={12} lineHeight={16} style={{ padding: 10, paddingLeft: 16 }}>{`${error} Try again in a moment.`}</Label>}
  </div>
}

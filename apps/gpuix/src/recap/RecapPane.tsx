// The thread's recap tab: a generated summary of its settled history, cached
// on the thread's machine. Quiet and scannable: the header names when it was
// generated and through which turn, a stale chip appears when newer turns
// exist, and generation never blocks reading the recap or the chat beside it.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ThreadRecapState } from '../../../../packages/koko-client/src/types.ts'
import { callThread } from '../state.ts'
import { useThreadRecord } from '../tabs/Strip.tsx'
import { Badge } from '../kit/Badge.tsx'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { LoadingLines } from '../dock/loading.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { RECAP_FOOTNOTE, recapMetaLabel, recapView, STALE_DETAIL, STALE_LABEL } from '../../../../packages/koko-client/src/recap.ts'
import { NO_RECAP_YET, recapSpoken } from './recapSpoken.ts'

const GENERATING_POLL_MS = 2000

export function RecapPane({ threadId }: { threadId: string }) {
  const t = useTheme()
  const thread = useThreadRecord(threadId)
  const [state, setState] = useState<ThreadRecapState | null | 'failed'>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])

  const load = useCallback(async () => {
    try {
      const next = await callThread(threadId, 'threads.recap.get', { thread_id: threadId })
      if (live.current) { setState(next); setLoadError(null) }
    } catch (error) {
      if (live.current) { setState((current) => (current && current !== 'failed' ? current : 'failed')); setLoadError(error) }
    }
  }, [threadId])

  useEffect(() => { void load() }, [load])

  // Staleness follows the thread: a new turn landing re-reads the state.
  const lastSeq = thread?.last_seq
  const seenSeq = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (lastSeq === undefined) return
    if (seenSeq.current === undefined) { seenSeq.current = lastSeq; return }
    if (seenSeq.current !== lastSeq) { seenSeq.current = lastSeq; void load() }
  }, [lastSeq, load])

  const view = recapView(state)
  const generating = view.kind === 'empty' || view.kind === 'ready' ? view.generating : false
  useEffect(() => {
    if (!generating) return
    const timer = setInterval(() => { void load() }, GENERATING_POLL_MS)
    return () => clearInterval(timer)
  }, [generating, load])

  const generate = useCallback(async () => {
    try {
      const next = await callThread(threadId, 'threads.recap.generate', { thread_id: threadId })
      if (live.current) { setState(next); setLoadError(null) }
    } catch (error) {
      toastProblem(error, { action: 'generate the recap', retry: () => void generate(), projectId: thread?.project_id })
    }
  }, [threadId, thread?.project_id])

  const recap = state && state !== 'failed' ? state.recap : null
  const spoken = recapSpoken(view, recap ? recapMetaLabel(recap.generated_at, recap.turn_count) : null, !!recap?.stale)
  // One announcer mounted across loading, failed, empty, and ready, so each
  // state arrives as a label change instead of mounting with content.
  const shell = (content: ReactNode) => (
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
      <div testId="recap-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {content}
    </div>
  )
  if (view.kind === 'loading') return shell(<LoadingLines testId="recap-loading" />)
  if (view.kind === 'unavailable') {
    return shell(<div style={{ padding: 16 }}><ProblemLine error={loadError} action="load the recap" retry={() => void load()} testId="recap-problem" /></div>)
  }

  return shell(
    <div testId="recap-pane" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, paddingLeft: 16, paddingRight: 8, paddingTop: 4, paddingBottom: 4, flexShrink: 0, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
        <Label color={t.text} size={13} weight={600}>Recap</Label>
        {recap && <div testId="recap-meta" style={{ display: 'flex', flexShrink: 1, minWidth: 0 }}><Label color={t.textSecondary} size={12} truncate>{recapMetaLabel(recap.generated_at, recap.turn_count)}</Label></div>}
        {recap?.stale && (
          <div testId="recap-stale" style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <Badge variant="warning" size="lg">{STALE_LABEL}</Badge>
            <Label color={t.textSecondary} size={12}>{STALE_DETAIL}</Label>
          </div>
        )}
        <div style={{ flexGrow: 1 }} />
        {generating && <Label color={t.textSecondary} size={12}>Generating…</Label>}
        {/* With no recap yet, the empty state owns the one primary action. */}
        {recap && (
          <Button size="sm" variant="secondary" busy={generating} testId="recap-generate" onClick={() => void generate()}>
            {generating ? 'Generating' : 'Regenerate'}
          </Button>
        )}
      </div>
      {view.error && (
        <div testId="recap-error" style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 8, paddingTop: 8, paddingBottom: 8, flexShrink: 0, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
          <Label color={t.textSecondary} size={12} style={{ flexShrink: 1 }}>{view.error}</Label>
          <div style={{ flexGrow: 1 }} />
          <Button size="sm" variant="ghost" testId="recap-retry" onClick={() => void generate()}>Retry</Button>
        </div>
      )}
      {recap ? (
        <div testId="recap-scroll" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flexGrow: 1, minHeight: 0, overflow: 'scroll' }}>
          <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 720, paddingLeft: 24, paddingRight: 24, paddingTop: 20, paddingBottom: 32 }}>
            <FencedMarkdown testId="recap-body" document threadId={threadId} source={recap.text} theme={cachedMarkdownTheme(t)} style={{ color: t.text, userSelect: 'text' }} />
            <Label color={t.textTertiary} size={12} style={{ marginTop: 24 }}>{RECAP_FOOTNOTE}</Label>
          </div>
        </div>
      ) : (
        <Empty testId="recap-empty">
          <EmptyHeader play={false}>
            <EmptyMedia variant="icon" icon={N.clock} />
            <EmptyTitle>{NO_RECAP_YET}</EmptyTitle>
            <EmptyDescription>
              Generate a summary of this thread so far: its objective, decisions, current state, and open items. It is cached with the thread and marked stale as new turns land.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="primary" busy={generating} testId="recap-empty-generate" onClick={() => void generate()}>
              {generating ? 'Generating' : 'Generate recap'}
            </Button>
          </EmptyContent>
        </Empty>
      )}
    </div>,
  )
}

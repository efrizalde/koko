import { Working } from '../kit/Working.tsx'
import { useEffect, useState } from 'react'
import type { GitStatus, Thread } from '../../../../packages/koko-client/src/types.ts'
import { callThread, machineOfThreadId, useApp } from '../state.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { gitStatusMissKey, gitStatusMisses } from '../../../../packages/koko-client/src/negativeCache.ts'
import { gitStatusRefreshes } from '../../../../packages/koko-client/src/gitStatusRefresh.ts'
import { ProblemState } from '../kit/Problem.tsx'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { Detail } from '../pulls/PrDetail.tsx'
import { goPage } from '../nav/history.ts'
import { Label, useTheme } from '../ui.tsx'
import { N } from '../nav/glyphs.ts'
import { Button } from '../kit/Button.tsx'
import { publishSurfaceReference, stripUrlCredentials } from '../nav/copySurface.ts'
import { NO_LINKED_PULL_REQUEST, reviewSpoken } from './reviewSpoken.ts'
export function ReviewPane({ thread, width }: { thread: Thread; width: number }) {
  const t = useTheme()
  const project = useApp(s => s.projects.find(p => p.id === thread.project_id))
  const [git, setGit] = useState<GitStatus | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [revision, refresh] = useState(0)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    setError(null)
    // Latest successful commit wins (#1072): a status refresh that succeeds
    // still lands when a newer one failed or is still pending.
    const key = `review:${thread.id}`
    const unsubscribe = gitStatusRefreshes.subscribe<GitStatus>(key, (result) => { setGit(result); setError(null); setLoadedFor(thread.id) })
    void gitStatusRefreshes.refresh(key, () => gitStatusMisses.read(
      // A deleted working folder answers the same until it is restored (#479): remembered for a short window.
      activeEnvironment().id,
      gitStatusMissKey(machineOfThreadId(thread.id) ?? 'local', thread.id),
      () => callThread(thread.id, 'git.status', { thread_id: thread.id }),
    ), () => {}).then((result) => {
      if ('error' in result && alive && gitStatusRefreshes.committedSequence(key) < result.sequence) { setError(result.error ?? new Error('Unknown failure')); setLoadedFor(thread.id) }
    })
    return () => { alive = false; unsubscribe() }
  }, [thread.id, thread.status, revision])
  // ⌘⇧C (#332): the linked pull request's URL is this surface's reference.
  useEffect(() => {
    const url = git?.pull_request?.url
    publishSurfaceReference(`review:${thread.id}`, url ? { kind: 'pull-request-url', text: stripUrlCredentials(url) } : null)
  }, [git, thread.id])
  useEffect(() => () => publishSurfaceReference(`review:${thread.id}`, null), [thread.id])
  const spoken = reviewSpoken(loadedFor === thread.id, !!error && !(git?.pull_request && project), git?.pull_request && project ? git.pull_request : null)
  const announcer = <div testId="dock-review-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  if (git?.pull_request && project) return <div testId="dock-review" style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>{announcer}<Detail key={`${git.pull_request.repo ?? ''}:${git.pull_request.number}`} project={project} number={git.pull_request.number} repo={git.pull_request.repo} width={width} onBack={() => goPage('pulls')} onChanged={() => refresh(n => n + 1)} /></div>
  if (error) {
    const view = describe(error, { action: 'load this branch', goal: 'see this branch' })
    return <div testId="dock-review" style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>{announcer}<ProblemState {...problemProps(view, { retry: () => refresh(n => n + 1), projectId: thread.project_id }, 'dock-review-problem')} /></div>
  }
  return <div testId="dock-review" style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 20 }}>{announcer}{git ? <Label color={t.textSecondary} size={12} style={{ textAlign: 'center' }}>{NO_LINKED_PULL_REQUEST}</Label> : <Working size={12} label="Loading pull request" />}<Button testId="dock-review-refresh" onClick={() => refresh(n => n + 1)}>Refresh branch</Button><Button variant="ghost" onClick={() => goPage('pulls')}>Open pull requests</Button></div>
}

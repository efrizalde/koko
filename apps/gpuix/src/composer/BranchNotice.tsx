// The branch-resume notice (#199): a quiet tray above the composer when a
// settled local thread last ran on a different branch than the checkout is
// on now, naming both and what sending does. It never blocks sending; the
// send records the current branch and the notice clears. The checkout's
// branch is read through `git.branches`, cached briefly per project and
// refreshed when the window becomes visible again (the usual way back from
// switching branches in a terminal) and on a slow tick while settled, never
// on a keystroke and never during a running turn.
import { useEffect, useState } from 'react'
import { branchMismatch, branchNoticeEligible, branchNoticeText, type BranchMismatch } from '../../../../packages/koko-client/src/branchNotice.ts'
import { isFreeChatProject } from '../../../../packages/koko-client/src/types.ts'
import { branchMissKey, permanentMissKind, sharedNegativeCache } from '../../../../packages/koko-client/src/negativeCache.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { Icon } from '../icons.tsx'
import { Tip } from '../nav/overlay.tsx'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { ownProjectId, threadClientOrNull, type StateThread } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { G } from './glyphs.ts'
import { TrayFrame } from './Tray.tsx'

const CACHE_MS = 5_000
const REFRESH_MS = 15_000
const cache = new Map<string, { branch: string | null; at: number }>()
const inflight = new Map<string, Promise<string | null>>()

function readCurrentBranch(thread: StateThread, force: boolean): Promise<string | null> {
  const projectId = ownProjectId(thread)
  const hit = cache.get(projectId)
  // A denied or gone checkout is remembered for the miss window (#479): the
  // visibility refresh and the slow tick share that one deadline instead of
  // re-probing every 15 seconds, and no stale branch is shown for it. Hits
  // never renew the window, so restored access is picked up on the first
  // read after it expires. There is no explicit refresh here to bypass it.
  const account = activeEnvironment().id
  const missKey = branchMissKey(projectId)
  if (sharedNegativeCache.lookup(account, missKey)) return Promise.resolve(null)
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.branch)
  const pending = inflight.get(projectId)
  if (pending) return pending
  const client = threadClientOrNull(thread.id, thread.machineId)
  if (!client) return Promise.resolve(hit?.branch ?? null)
  const probe = sharedNegativeCache.begin(account)
  const read = client
    .call('git.branches', { project_id: projectId })
    .then((result) => {
      if (activeEnvironment().id === account) sharedNegativeCache.forget(account, missKey)
      return result.current ?? null
    })
    .catch((error) => {
      const miss = permanentMissKind(error)
      if (!miss) return hit?.branch ?? null
      sharedNegativeCache.record(probe, missKey, miss)
      return null
    })
    .then((branch) => {
      cache.set(projectId, { branch, at: Date.now() })
      inflight.delete(projectId)
      return branch
    })
  inflight.set(projectId, read)
  return read
}

export function BranchNotice({ thread, active }: { thread: StateThread; active: boolean }) {
  const remote = !!thread.machineId
  const eligible = !active && !isFreeChatProject(thread.project_id) && branchNoticeEligible(thread, remote)
  const [current, setCurrent] = useState<string | null>(null)

  useEffect(() => {
    if (!eligible) return
    let live = true
    const refresh = (force: boolean) => {
      void readCurrentBranch(thread, force).then((branch) => {
        if (live) setCurrent(branch)
      })
    }
    refresh(false)
    const stopVisibility = onWindowVisibility((visible) => {
      if (visible) refresh(true)
    })
    const tick = setInterval(() => {
      if (isWindowVisible()) refresh(true)
    }, REFRESH_MS)
    return () => {
      live = false
      stopVisibility()
      clearInterval(tick)
    }
    // The thread object changes identity on every update; the notice only
    // re-reads when the thread, its recorded branch, or its settled state
    // changes, plus the visibility and tick refreshes above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligible, thread.id, thread.branch, thread.project_id])

  const mismatch = eligible ? branchMismatch(thread, current, remote) : null
  if (!mismatch) return null
  return <BranchNoticeView mismatch={mismatch} />
}

export function BranchNoticeView({ mismatch }: { mismatch: BranchMismatch }) {
  const t = useTheme()
  const text = branchNoticeText(mismatch)
  return (
    <TrayFrame testId="branch-notice">
      <Tip label={text} side="top" rootStyle={{ flexGrow: 1, flexShrink: 1, minWidth: 0, alignItems: 'center' }}>
        <div
          testId="branch-notice-text"
          role="status"
          aria-live="polite"
          aria-label={text}
          tabIndex={0}
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 32, paddingLeft: 4, paddingRight: 4, borderRadius: 6 }}
        >
          <Icon source={G.branch} size={14} color={t.textSecondary} />
          <Label color={t.textSecondary} size={12} lineHeight={16} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            {`Last ran on ${mismatch.threadBranch} → now on ${mismatch.currentBranch}. Sending resumes it on ${mismatch.currentBranch}.`}
          </Label>
        </div>
      </Tip>
    </TrayFrame>
  )
}

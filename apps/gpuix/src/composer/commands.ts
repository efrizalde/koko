// The slash commands of an open thread (`views/Thread.tsx` `commands`): sessions,
// compact, the harness's own commands, new, reconnect, stop, the dock panels,
// pull request, archive, settings and usage.
import { openTab } from '../tabs/open.ts'
import { useMemo } from 'react'
import { threadCommandSpecs, type ThreadCommandId } from '@/lib/threadCommands'
import { isFreeChatProject } from '../../../../packages/koko-client/src/types.ts'
import { canCompactThread } from '../../../../packages/koko-client/src/compaction.ts'
import { chooseTab, setDock, type DockTab } from '../dock/store.ts'
import { N } from '../nav/glyphs.ts'
import { goPage, newThread } from '../nav/history.ts'
import { archiveThread } from '../nav/actions.ts'
import { setNav } from '../nav/store.ts'
import { openSessionScope } from '../nav/sessionSource.ts'
import { launchBrowser } from '../preview/browser.ts'
import { toast } from '../shell/toasts.tsx'
import { callThread, getState, threadClientOrNull, useApp, type StateThread } from '../state.ts'
import { showDialog } from '../dialogs/store.ts'
import { lastReplyFork } from '../../../../packages/koko-client/src/forkCommand.ts'
import { toastProblem } from '../problems/toast.ts'
import { autoFollowPull } from '../pulls/follow.ts'
import { SESSION_CLEAR_FEATURE, THREAD_ASIDE_FEATURE, type MethodName, type ParamsOf } from '../../../../packages/koko-client/src/types.ts'
import { G } from './glyphs.ts'
import { interruptThread } from './store.ts'
import type { SlashCommand } from './Completion.tsx'

const EMPTY: never[] = []

export function useThreadCommands(thread: StateThread | null, attach: () => void, requestStop?: () => void): SlashCommand[] {
  const nativeCommands = useApp(s => (thread && s.open.thread?.id === thread.id ? s.open.providerCommands : undefined) ?? EMPTY)
  const freeChat = !!thread && isFreeChatProject(thread.project_id)
  const canCompact = !!thread && canCompactThread(thread.provider.kind, !!thread.provider_session_id, nativeCommands)
  // `/clear` needs a daemon that has it (`session.clear.v1`) on the thread's machine.
  const canClear = !!thread && !thread.subagent && !!threadClientOrNull(thread.id, thread.machineId)?.info?.features?.includes(SESSION_CLEAR_FEATURE)
  // `/btw` needs `threads.aside` (`thread.aside.v1`) there too.
  const canAside = !!thread && !thread.subagent && !!threadClientOrNull(thread.id, thread.machineId)?.info?.features?.includes(THREAD_ASIDE_FEATURE)
  return useMemo<SlashCommand[]>(() => {
    if (!thread) return []
    const panel = (tab: DockTab) => () => { setDock(thread.id, { open: true }); chooseTab(thread.id, tab) }
    const sessions = () => openSessionScope(thread.project_id, thread.machineId)
    const call = <M extends MethodName>(method: M, params: ParamsOf<M>) => callThread(thread.id, method, params, thread.machineId)
    const forkCheck = () => {
      const open = getState().open
      return open.thread?.id === thread.id
        ? lastReplyFork(open.blocks, { subagent: !!thread.subagent })
        : { reason: 'This thread is still loading. Try again in a moment.' }
    }
    const handlers: Record<ThreadCommandId, { icon: string; run: () => void; canRun?: () => boolean; insert?: boolean; invocation?: string }> = {
      resume: { icon: G.clock, run: sessions },
      sessions: { icon: G.clock, run: sessions },
      compact: { icon: G.workflow, run: () => {
        void call('threads.compact', { thread_id: thread.id }).catch(error => toastProblem(error, { action: 'compact the context' }))
      } },
      clear: { icon: G.workflow, run: () => {
        void call('threads.session.clear', { thread_id: thread.id }).catch(error => toastProblem(error, { action: 'start a new session' }))
      } },
      new: { icon: N.newThread, run: () => newThread(freeChat ? undefined : thread.project_id) },
      // /btw types itself into the prompt; the question follows it and Enter asks (`Composer.tsx` submit).
      btw: { icon: G.spark, insert: true, invocation: 'btw', run: () => {} },
      // /fork opens the same environment choice as forking that reply
      // directly; a last reply that cannot be forked refuses before the
      // draft is touched, and never falls back to an older reply.
      fork: { icon: N.forkThread,
        canRun: () => {
          const check = forkCheck()
          if ('reason' in check) toast.warning("Can't fork from the last reply", { description: check.reason })
          return !('reason' in check)
        },
        run: () => {
          const check = forkCheck()
          if ('turnId' in check) showDialog({ kind: 'fork-turn', threadId: thread.id, turnId: check.turnId })
        } },
      reconnect: { icon: G.workflow, run: () => {
        void call('threads.release', { thread_id: thread.id }).then(() => toast('Agent released', { description: 'Your next message resumes the saved conversation.' })).catch(error => toastProblem(error, { action: 'release the agent' }))
      } },
      // /stop enters the composer's shared stopping state (#735) when wired.
      stop: { icon: N.stop, run: () => requestStop ? requestStop() : void interruptThread(thread.id).catch(() => {}) },
      activity: { icon: G.workflow, run: panel('activity') },
      agents: { icon: N.users, run: panel('agents') },
      attach: { icon: G.paperclip, run: attach },
      terminal: { icon: G.terminal, run: () => { void call('terminals.create', { thread_id: thread.id, cols: 100, rows: 24 }).then(info => openTab(thread.id, { kind: 'terminal', id: info.id })).catch(error => toastProblem(error, { action: 'open a terminal' })) } },
      changes: { icon: G.changes, run: panel('changes') },
      files: { icon: G.folders, run: panel('explorer') },
      environment: { icon: N.branch, run: panel('changes') },
      pr: { icon: N.pullRequest, run: () => {
        void call('github.pr.create', { thread_id: thread.id })
          .then(pr => { autoFollowPull(thread.project_id, pr); toast('Pull request opened', { description: pr.title, action: { label: 'Open', onClick: () => void launchBrowser(pr.url).catch(error => toastProblem(error, { action: 'open the pull request' })) } }) })
          .catch(error => toastProblem(error, { action: 'create the pull request', goal: 'create pull requests', projectId: thread.project_id }))
      } },
      archive: { icon: N.archive, run: () => void archiveThread(thread.id) },
      settings: { icon: N.settings, run: () => setNav({ settingsOpen: true }) },
      usage: { icon: N.usage, run: () => goPage('usage') },
    }
    // The names, hints and order are the desktop's (`lib/threadCommands.ts`); only the icons and handlers are ours.
    return threadCommandSpecs({ freeChat, canCompact, canClear, canAside, providerKind: thread.provider.kind, nativeCommands }).map((spec): SlashCommand =>
      spec.kind === 'native'
        ? { name: spec.name, label: spec.label, invocation: spec.invocation, hint: spec.hint, icon: G.terminal, insert: true, run: () => {} }
        : { name: spec.name, hint: spec.hint, ...handlers[spec.id] })
  }, [thread?.id, thread?.project_id, thread?.machineId, thread?.provider.kind, freeChat, canCompact, canClear, canAside, nativeCommands, attach, requestStop])
}

// A failed turn as the shared ProblemRow, with the fix beside the words. When the daemon named the cause (signed out, usage limit,
// offline, ...) `describeTurnFailure` writes the copy and `problems/actions.ts` runs the buttons; otherwise the agent's text is sorted by
// its words (`TurnTextProblem`).
import { useMemo } from 'react'
import { describeTurnFailure } from '../../../../packages/koko-client/src/problems.ts'
import type { ContentPart, Problem, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { openThreadModelPicker } from '../composer/focus.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { threadClient, useApp } from '../state.ts'

/**
 * Sends the failed turn's message again: the same parts, attachments
 * included, as a new message, so nothing the failed turn did is rewritten.
 * Only a definite rejection offers this; an outcome-unknown turn has no
 * retry action. A failed resend says so instead of vanishing.
 */
function resend(threadId: ThreadId, parts: ContentPart[]) {
  void threadClient(threadId)
    ?.call('threads.send', { thread_id: threadId, message: { parts } })
    .catch((error) => toastProblem(error, { action: 'send your message again' }))
}

export function TurnProblem({ threadId, error, problem, parts, projectId }: { threadId: ThreadId; error: string; problem: Problem; parts?: ContentPart[]; projectId?: string }) {
  const thread = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread : undefined))
  const provider = thread?.provider
  const readOnly = !!thread?.subagent
  const props = useMemo(() => {
    if (!provider) return null
    const view = describeTurnFailure({ error, problem }, { provider: provider.kind, instance: provider.instance })
    return view
      ? problemProps(
          view,
          {
            retry: parts?.length ? () => resend(threadId, parts) : undefined,
            chooseModel: readOnly ? undefined : () => { openThreadModelPicker(threadId) },
          },
          'turn-problem',
        )
      : null
  }, [provider?.kind, provider?.instance, readOnly, error, problem, threadId, parts])
  return props ? <ProblemRow {...props} flush /> : <TurnTextProblem error={error} projectId={projectId} />
}

/** A failed turn the daemon sent no `problem` for (older daemons, unrecognised causes): the agent's own text sorted by its words. */
export function TurnTextProblem({ error, projectId }: { error: string; projectId?: string }) {
  const props = useMemo(() => problemProps(describe(new Error(error), { action: 'finish this reply' }), { projectId }, 'turn-problem'), [error, projectId])
  return <ProblemRow {...props} flush />
}

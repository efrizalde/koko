import type { ForkEnvironment } from '../../../../packages/koko-client/src/types.ts'

export function forkFromTurnSpoken({ busy, error }: { busy: ForkEnvironment | null; error: string | null }): string {
  const failure = error?.trim()
  if (failure) return /[.!?]$/.test(failure) ? failure : `${failure}.`
  if (busy === 'worktree') return 'Forking into a new worktree.'
  if (busy === 'local') return 'Forking into the same folder.'
  return ''
}

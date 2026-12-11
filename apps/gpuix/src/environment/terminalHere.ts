// "Open terminal here" in the Environment panel: a shell in the thread's worktree, on the machine that runs the
// thread. Pure: the panel supplies what it knows and renders the verdict. The daemon resolves the working
// directory from its own thread record (`terminals.create` with `thread_id`), so `cwd` here only names the
// folder the action is scoped to; it is never sent to another machine as a path to trust.

export interface TerminalHereInput {
  /** The thread's worktree folder; `null` when the thread runs in the project checkout, `undefined` while the thread loads. */
  worktreePath: string | null | undefined
  /** Whether the machine that runs the thread can be reached now (always true for this computer). */
  live: boolean
  /** That machine's name, when it is not this computer. */
  machineName?: string | null
}

export type TerminalHereState =
  | { enabled: true; cwd: string }
  | { enabled: false; reason?: string }

export function terminalHereState(input: TerminalHereInput): TerminalHereState {
  if (input.worktreePath === undefined) return { enabled: false }
  if (!input.worktreePath) return { enabled: false, reason: 'This thread has no worktree' }
  if (!input.live) return { enabled: false, reason: input.machineName ? `${input.machineName} is offline` : 'This machine is offline' }
  return { enabled: true, cwd: input.worktreePath }
}

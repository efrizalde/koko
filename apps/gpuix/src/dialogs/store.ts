import { useSyncExternalStore } from 'react'
import type { ProblemReport } from '../../../../packages/koko-client/src/report.ts'
import type { ProviderKind } from '../../../../packages/koko-client/src/types.ts'
type Dialog =
  /** `group`: the folder picker titled "Choose the group folder", which leads to the group sheet. */
  | { kind: 'project'; group?: boolean }
  /** The group sheet for a chosen folder. */
  | { kind: 'group'; path: string }
  /** The members of a group project (sidebar menu, palette, badge card). */
  | { kind: 'repositories'; projectId: string }
  | { kind: 'worktree'; threadId: string; machineId?: string }
  /** Export a thread as a ZIP (`dialogs/ExportThread.tsx`); built on the thread's machine. */
  | { kind: 'export'; threadId: string; machineId?: string }
  /** Fork a thread from a settled turn on this machine (`transcript/ForkFromTurnDialog.tsx`); no `turnId` forks the whole thread. */
  | { kind: 'fork-turn'; threadId: string; turnId?: string }
  /** Fork a thread to another machine (`fork/ForkSheet.tsx`); `machineId` names the thread's machine when it is not this one. */
  | { kind: 'fork'; threadId: string; machineId?: string }
  /** Continue a thread on another machine (the same sheet, `mode="move"`): the thread moves and this one becomes read-only. */
  | { kind: 'move'; threadId: string; machineId?: string }
  /** Add a project to another machine (`provision/ProvisionSheet.tsx`); `machineId` is the machine of the row it was opened on. */
  | { kind: 'provision'; projectId: string; machineId?: string }
  /** `named`: an Antigravity account of its own, next to this computer's login. `items`: sign-ins on chosen machines, one after
   *  another (`accounts/queue.ts`); without them the sheet picks the agent and the machines, or signs `instance` in here. */
  | { kind: 'account'; provider?: ProviderKind; instance?: string; named?: boolean; items?: import('../accounts/queue.ts').SignInItem[] }
  /** Review the redacted GitHub issue for a failure before it opens in the browser (`problems/report.ts`). */
  | { kind: 'report'; draft: ProblemReport }
  /** The previous run crashed: offer the report, whose redacted draft is already composed (`shell/crash.ts`). */
  | { kind: 'crash'; draft: ProblemReport }
  /** Add a workspace secret through the masked prompt (`dialogs/AddSecret.tsx`); the thread's workspace, or the project's. */
  | { kind: 'secret'; threadId?: string; projectId?: string }
  /** Snooze a thread: presets plus a custom time (`dialogs/Snooze.tsx`). */
  | { kind: 'snooze'; threadId: string }
let dialog: Dialog | null = null
const listeners = new Set<() => void>()
export type WorkspaceDialog = NonNullable<typeof dialog>
export function showDialog(next: Dialog | null) { dialog = next; for (const listener of listeners) listener() }
export const dialogOpen = () => dialog !== null
export function useDialog() { return useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn) } }, () => dialog) }

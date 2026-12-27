import { useDialogInstance, closeDialog } from './store.ts'
import { Account } from './Account.tsx'
import { CrashOffer } from './CrashOffer.tsx'
import { ReportProblem } from './ReportProblem.tsx'
import { ProjectPicker } from './ProjectPicker.tsx'
import { GroupProject } from './GroupProject.tsx'
import { Repositories } from './Repositories.tsx'
import { Folders } from './Folders.tsx'
import { NewProject } from './NewProject.tsx'
import { WorktreeCleanup } from './WorktreeCleanup.tsx'
import { MergeBranch } from './MergeBranch.tsx'
import { ExportThread } from './ExportThread.tsx'
import { ForkSheet } from '../fork/ForkSheet.tsx'
import { ForkFromTurnDialog } from '../transcript/ForkFromTurnDialog.tsx'
import { ProvisionSheet } from '../provision/ProvisionSheet.tsx'
import { AddSecret } from './AddSecret.tsx'
import { CloneProject } from './CloneProject.tsx'
import { SnoozeDialog } from './Snooze.tsx'
import { GoalDialog } from './Goal.tsx'

export function WorkspaceDialogs() {
  const { dialog, instance } = useDialogInstance()
  // Scoped to this opening: a late success or failure from a dialog the reader
  // has left cannot close the dialog now on screen, and the instance key keeps
  // busy/error state from carrying into the next opening.
  const close = () => closeDialog(instance)
  const key = (scope: string) => `${instance}:${scope}`
  if (dialog?.kind === 'project') return <ProjectPicker key={key(dialog.group ? 'group' : 'single')} close={close} group={dialog.group} />
  if (dialog?.kind === 'group') return <GroupProject key={key(dialog.path)} path={dialog.path} close={close} />
  if (dialog?.kind === 'repositories') return <Repositories key={key(dialog.projectId)} projectId={dialog.projectId} close={close} />
  if (dialog?.kind === 'folders') return <Folders key={key(`folders:${dialog.projectId}`)} projectId={dialog.projectId} initialPaths={dialog.initialPaths} close={close} />
  if (dialog?.kind === 'new-project') return <NewProject key={key('new-project')} paths={dialog.paths} close={close} />
  if (dialog?.kind === 'worktree') return <WorktreeCleanup key={key(dialog.threadId)} threadId={dialog.threadId} machineId={dialog.machineId} close={close} />
  if (dialog?.kind === 'worktree-merge') return <MergeBranch key={key(dialog.threadId)} threadId={dialog.threadId} machineId={dialog.machineId} close={close} />
  if (dialog?.kind === 'export') return <ExportThread key={key(`${dialog.machineId ?? ''}:${dialog.threadId}`)} threadId={dialog.threadId} machineId={dialog.machineId} close={close} />
  if (dialog?.kind === 'fork') return <ForkSheet key={key(`${dialog.machineId ?? ''}:${dialog.threadId}`)} threadId={dialog.threadId} {...(dialog.machineId ? { machineId: dialog.machineId } : {})} close={close} />
  if (dialog?.kind === 'fork-turn') return <ForkFromTurnDialog key={key(`${dialog.threadId}:${dialog.turnId ?? ''}`)} threadId={dialog.threadId} turnId={dialog.turnId ?? null} onClose={close} />
  if (dialog?.kind === 'move') return <ForkSheet key={key(`move:${dialog.machineId ?? ''}:${dialog.threadId}`)} mode="move" threadId={dialog.threadId} {...(dialog.machineId ? { machineId: dialog.machineId } : {})} close={close} />
  if (dialog?.kind === 'provision') return <ProvisionSheet key={key(`provision:${dialog.machineId ?? ''}:${dialog.projectId}`)} projectId={dialog.projectId} {...(dialog.machineId ? { machineId: dialog.machineId } : {})} close={close} />
  if (dialog?.kind === 'report') return <ReportProblem key={key('report')} draft={dialog.draft} close={close} />
  if (dialog?.kind === 'crash') return <CrashOffer key={key('crash')} draft={dialog.draft} close={close} />
  if (dialog?.kind === 'clone-project') return <CloneProject key={key('clone')} close={close} />
  if (dialog?.kind === 'secret') return <AddSecret key={key(`${dialog.threadId ?? ''}:${dialog.projectId ?? ''}`)} threadId={dialog.threadId} projectId={dialog.projectId} close={close} />
  if (dialog?.kind === 'snooze') return <SnoozeDialog key={key(dialog.threadId)} threadId={dialog.threadId} close={close} />
  if (dialog?.kind === 'goal') return <GoalDialog key={key(`${dialog.machineId ?? ''}:${dialog.threadId}`)} threadId={dialog.threadId} machineId={dialog.machineId} close={close} />
  if (dialog?.kind === 'account') return <Account key={key(`${dialog.provider ?? ''}:${dialog.instance ?? ''}:${dialog.named ? 'named' : ''}:${dialog.items?.map((item) => item.id).join(',') ?? ''}`)} close={close} provider={dialog.provider} instance={dialog.instance} named={dialog.named} items={dialog.items} />
  return null
}

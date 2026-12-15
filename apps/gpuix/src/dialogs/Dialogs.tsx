import { useDialog, showDialog } from './store.ts'
import { Account } from './Account.tsx'
import { CrashOffer } from './CrashOffer.tsx'
import { ReportProblem } from './ReportProblem.tsx'
import { ProjectPicker } from './ProjectPicker.tsx'
import { GroupProject } from './GroupProject.tsx'
import { Repositories } from './Repositories.tsx'
import { WorktreeCleanup } from './WorktreeCleanup.tsx'
import { ExportThread } from './ExportThread.tsx'
import { ForkSheet } from '../fork/ForkSheet.tsx'
import { ForkFromTurnDialog } from '../transcript/ForkFromTurnDialog.tsx'
import { ProvisionSheet } from '../provision/ProvisionSheet.tsx'
import { AddSecret } from './AddSecret.tsx'
import { SnoozeDialog } from './Snooze.tsx'

export function WorkspaceDialogs() {
  const dialog = useDialog()
  const close = () => showDialog(null)
  if (dialog?.kind === 'project') return <ProjectPicker key={dialog.group ? 'group' : 'single'} close={close} group={dialog.group} />
  if (dialog?.kind === 'group') return <GroupProject key={dialog.path} path={dialog.path} close={close} />
  if (dialog?.kind === 'repositories') return <Repositories key={dialog.projectId} projectId={dialog.projectId} close={close} />
  if (dialog?.kind === 'worktree') return <WorktreeCleanup key={dialog.threadId} threadId={dialog.threadId} machineId={dialog.machineId} close={close} />
  if (dialog?.kind === 'export') return <ExportThread key={`${dialog.machineId ?? ''}:${dialog.threadId}`} threadId={dialog.threadId} machineId={dialog.machineId} close={close} />
  if (dialog?.kind === 'fork') return <ForkSheet key={`${dialog.machineId ?? ''}:${dialog.threadId}`} threadId={dialog.threadId} {...(dialog.machineId ? { machineId: dialog.machineId } : {})} close={close} />
  if (dialog?.kind === 'fork-turn') return <ForkFromTurnDialog key={`${dialog.threadId}:${dialog.turnId ?? ''}`} threadId={dialog.threadId} turnId={dialog.turnId ?? null} onClose={close} />
  if (dialog?.kind === 'move') return <ForkSheet key={`move:${dialog.machineId ?? ''}:${dialog.threadId}`} mode="move" threadId={dialog.threadId} {...(dialog.machineId ? { machineId: dialog.machineId } : {})} close={close} />
  if (dialog?.kind === 'provision') return <ProvisionSheet key={`provision:${dialog.machineId ?? ''}:${dialog.projectId}`} projectId={dialog.projectId} {...(dialog.machineId ? { machineId: dialog.machineId } : {})} close={close} />
  if (dialog?.kind === 'report') return <ReportProblem draft={dialog.draft} close={close} />
  if (dialog?.kind === 'crash') return <CrashOffer draft={dialog.draft} close={close} />
  if (dialog?.kind === 'secret') return <AddSecret key={`${dialog.threadId ?? ''}:${dialog.projectId ?? ''}`} threadId={dialog.threadId} projectId={dialog.projectId} close={close} />
  if (dialog?.kind === 'snooze') return <SnoozeDialog key={dialog.threadId} threadId={dialog.threadId} close={close} />
  if (dialog?.kind === 'account') return <Account key={`${dialog.provider ?? ''}:${dialog.instance ?? ''}:${dialog.named ? 'named' : ''}:${dialog.items?.map((item) => item.id).join(',') ?? ''}`} close={close} provider={dialog.provider} instance={dialog.instance} named={dialog.named} items={dialog.items} />
  return null
}

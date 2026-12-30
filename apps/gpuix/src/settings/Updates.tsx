import { SwapOnChange } from '../motion/kit.tsx'
import { isUpdating, updateAllConfirmation, type UpdateRow } from '../../../../packages/koko-client/src/updateRun.ts'
import type { MachineCard } from '../../../../packages/koko-client/src/types.ts'
import { AlertDialog, AlertDialogClose, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Label, ink, useTheme } from '../ui.tsx'
import { StatusDot } from '../sidebar/MachineFilter.tsx'
import { SuccessCheck } from '../motion/SuccessCheck.tsx'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { Row, Section } from './controls.tsx'
import { machineUpdatesSpoken } from './machineUpdatesModel.ts'
export function UpdatesSection({ rows, summary, busy, following, followBusy, onUpdate, onRetry, onFollow }: {
  rows: UpdateRow[]; summary: string; busy: boolean; following?: boolean; followBusy: boolean;
  onUpdate: () => void; onRetry: (id: string) => void; onFollow: (enabled: boolean) => void
}) {
  const t = useTheme()
  const active = rows.some(isUpdating)
  return <>
    <div testId="machine-updates-announcer" role="status" aria-live="polite" aria-label={machineUpdatesSpoken(rows, summary)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section id="machine-updates" title="Updates" accessory={<Button testId="machines-update-all" busy={busy} disabled={active} onClick={onUpdate}>Update all machines</Button>}>
    <Row title="" description={summary} />
    <div testId="machines-update-results" style={{ display: 'flex', flexDirection: 'column' }}>
      {rows.map(row => <div key={row.machineId} testId={`update-result-${row.machineId}`} style={{ display: 'flex', alignItems: 'center', gap: 12, paddingLeft: 18, paddingRight: 18, paddingTop: 10, paddingBottom: 10 }}>
        <div style={{ width: 12, flexShrink: 0, display: 'flex', justifyContent: 'center' }}>{row.phase === 'updated' ? <SuccessCheck size={12} color={t.green} /> : <StatusDot tone={row.phase === 'failed' ? 'bad' : isUpdating(row) ? 'warn' : 'idle'} busy={isUpdating(row)} />}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} size={14} lineHeight={21} weight={500}>{row.name}</Label>
          <SwapOnChange active={row.phase} style={{ justifyContent: 'flex-start' }} innerStyle={{ justifyContent: 'flex-start', minWidth: 0 }}><Label color={row.phase === 'failed' ? t.red : t.textSecondary} size={13} lineHeight={20}>{row.phase === 'failed' ? `Failed: ${row.text}` : row.text}</Label></SwapOnChange>
          {row.progress !== undefined && row.phase === 'downloading' && <div aria-label={`Download ${row.progress}%`} style={{ height: 3, borderRadius: 2, backgroundColor: ink(t, 0.1), width: 160 }}><div style={{ height: 3, borderRadius: 2, width: `${row.progress}%`, backgroundColor: t.textSecondary }} /></div>}
        </div>
        <Label color={t.textSecondary} size={13} lineHeight={20}>{isUpdating(row) && row.targetVersion ? `${row.currentVersion} → ${row.targetVersion}` : row.currentVersion}</Label>
        {row.phase === 'failed' && <Button size="sm" testId={`update-retry-${row.machineId}`} onClick={() => onRetry(row.machineId)}>Retry</Button>}
      </div>)}
    </div>
    <Row title="Keep all machines on the same version" description="A machine updates itself, once it is idle, when another one runs a newer version. A deb or rpm install shows the command to run instead."><Switch aria-label="Keep all machines on the same version" testId="machines-follow-updates" checked={!!following} disabled={following === undefined || followBusy} onCheckedChange={onFollow} /></Row>
    </Section>
  </>
}

/** The same confirmation the phone shows before Update all starts (#563): the version change, busy
 * machines waiting for their work, and offline or paused machines whose version is not verified. */
export function UpdateAllConfirm({ open, members, onOpenChange, onConfirm }: {
  open: boolean; members: readonly MachineCard[]; onOpenChange: (open: boolean) => void; onConfirm: () => void
}) {
  const t = useTheme()
  const confirmation = updateAllConfirmation(members)
  return <AlertDialog open={open} onOpenChange={onOpenChange} width={448} testId="machines-update-all-confirm">
    <AlertDialogHeader>
      <AlertDialogTitle>{confirmation.title}</AlertDialogTitle>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {confirmation.message.split('\n').map((line, i) => <Label key={i} color={t.textSecondary} size={14} lineHeight={19.25}>{line}</Label>)}
      </div>
    </AlertDialogHeader>
    <AlertDialogFooter>
      <AlertDialogClose variant="outline" testId="machines-update-all-cancel">Cancel</AlertDialogClose>
      <AlertDialogClose variant="primary" testId="machines-update-all-go" onClick={onConfirm}>{confirmation.confirm}</AlertDialogClose>
    </AlertDialogFooter>
  </AlertDialog>
}

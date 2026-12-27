// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// The Pal package and move dialogs (#248), mounted once by the Pals layer:
// - Export: choose whether the package brings the Pal's memory and what it knows about you (both off unless chosen), then save.
// - Import: what a package holds and asks for, read before anything is installed; Install makes a new Pal (its routines
//   arrive off), Update brings a newer version to the Pal it came from and keeps the user's edits.
// - Move to computer: the other members of the network; the Pal is removed here only after the other computer took it.
import { useState } from 'react'
import { useGpuixRequired } from '@gpuix/react'
import { formatBytes } from '../../../../../packages/koko-client/src/machineUtilities.ts'
import type { Pal, PalPackageSummary } from '../../../../../packages/koko-client/src/types.ts'
import { Button } from '../../kit/Button.tsx'
import { Checkbox } from '../../kit/Checkbox.tsx'
import { Dialog, DialogHeader, muted } from '../../nav/overlay.tsx'
import { ProblemLine } from '../../problems/Line.tsx'
import { timingPhrase } from '../../schedules/format.ts'
import { Label, useTheme } from '../../ui.tsx'
import { PalAvatarView } from '../PalAvatar.tsx'
import { moveTargets, packageAsks, packageContents, routineLine } from './logic.ts'
import { PALS_TRANSFER_FEATURE, localMachineId, useMachineFacts } from './remote.ts'
import { palTransferSpoken, type PalTransferAction } from './transferSpoken.ts'
import {
  closeExportPal,
  closeInspect,
  closeMovePal,
  exportPalPackage,
  installInspected,
  movePal,
  updateFromInspected,
  useTransferUi,
} from './store.ts'

export function TransferDialogs() {
  const exporting = useTransferUi((s) => s.exporting)
  const inspecting = useTransferUi((s) => s.inspecting)
  const moving = useTransferUi((s) => s.moving)
  return (
    <>
      {exporting && <ExportPalDialog key={`export-${exporting.pal.id}`} pal={exporting.pal} machineId={exporting.machineId} />}
      {inspecting && <InspectPackageDialog key={`inspect-${inspecting.summary.package_id}`} summary={inspecting.summary} />}
      {moving && <MovePalDialog key={`move-${moving.pal.id}`} pal={moving.pal} machineId={moving.machineId} />}
    </>
  )
}

function TransferAnnouncer({ action, testId }: { action: PalTransferAction | null; testId: string }) {
  return <div testId={testId} role="status" aria-live="polite" aria-label={palTransferSpoken(action)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

function Choice({ checked, onChange, title, detail, testId }: { checked: boolean; onChange: (next: boolean) => void; title: string; detail: string; testId: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
      <Checkbox checked={checked} onCheckedChange={(next) => onChange(next)} aria-label={title} testId={testId} />
      <div onClick={() => onChange(!checked)} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, cursor: 'pointer' }}>
        <Label color={t.text} size={14} lineHeight={20}>{title}</Label>
        <Label color={t.textSecondary} size={13} lineHeight={18}>{detail}</Label>
      </div>
    </div>
  )
}

function ExportPalDialog({ pal, machineId }: { pal: Pal; machineId: string | null }) {
  const host = useGpuixRequired()
  const [memory, setMemory] = useState(false)
  const [aboutYou, setAboutYou] = useState(false)
  const [action, setAction] = useState<PalTransferAction | null>(null)
  const [error, setError] = useState<unknown>(null)
  const name = pal.profile.name || 'this Pal'
  const busy = action !== null
  const save = async () => {
    if (busy) return
    setAction({ kind: 'export', name })
    setError(null)
    try {
      if (await exportPalPackage(host, pal, machineId, { memory, aboutYou })) closeExportPal()
    } catch (failure) {
      setError(failure)
    } finally {
      setAction(null)
    }
  }
  const dismiss = () => { if (!busy) closeExportPal() }
  return (
    <Dialog onClose={dismiss} width={480} testId="export-pal">
      <TransferAnnouncer action={action} testId="export-pal-announcer" />
      <DialogHeader title={`Export ${name}`} description="A .kokopal file with its personality, skills and routines. Routines arrive off wherever it is installed. Models stay with each computer." onClose={dismiss} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 12 }}>
        <Choice checked={memory} onChange={setMemory} title="Include its memory" detail="What it has saved while working with you." testId="export-pal-memory" />
        <Choice checked={aboutYou} onChange={setAboutYou} title="Include what it knows about you" detail="Only for a copy you keep. Anyone with the file can read it." testId="export-pal-about-you" />
        {error != null && <ProblemLine error={error} action={`export ${name}`} retry={() => void save()} testId="export-pal-problem" />}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
          <Button size="lg" variant="ghost" disabled={busy} onClick={dismiss}>Cancel</Button>
          <Button size="lg" variant="primary" busy={busy} testId="export-pal-save" onClick={() => void save()}>{busy ? 'Saving…' : 'Save file'}</Button>
        </div>
      </div>
    </Dialog>
  )
}

function Section({ title, lines, testId }: { title: string; lines: string[]; testId: string }) {
  const t = useTheme()
  if (!lines.length) return null
  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <Label color={muted(t, 0.7)} size={12} weight={600}>{title}</Label>
      {lines.map((line) => <Label key={line} color={t.text} size={14} lineHeight={20}>{line}</Label>)}
    </div>
  )
}

function InspectPackageDialog({ summary }: { summary: PalPackageSummary }) {
  const t = useTheme()
  const [action, setAction] = useState<PalTransferAction | null>(null)
  const [error, setError] = useState<{ failure: unknown; kind: 'install' | 'update' } | null>(null)
  const installed = summary.installed
  const busy = action?.kind === 'install' || action?.kind === 'update' ? action.kind : null
  const run = async (kind: 'install' | 'update') => {
    if (busy) return
    setAction({ kind, name: kind === 'update' && installed ? installed.name : summary.name })
    setError(null)
    try {
      await (kind === 'install' ? installInspected() : updateFromInspected())
    } catch (failure) {
      setError({ failure, kind })
    } finally {
      setAction(null)
    }
  }
  const dismiss = () => { if (!busy) closeInspect() }
  const routines = (summary.routines ?? []).map((routine) => routineLine(routine, timingPhrase))
  const newer = installed && installed.package_version !== summary.package_version
  return (
    <Dialog onClose={dismiss} width={520} testId="inspect-pal-package">
      <TransferAnnouncer action={action} testId="inspect-pal-package-announcer" />
      <DialogHeader title={`Install ${summary.name}?`} description={`Version ${summary.package_version} · ${formatBytes(summary.content_bytes)}. Nothing is installed until you choose.`} onClose={dismiss} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 12, maxHeight: 520, overflowY: 'scroll' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <PalAvatarView avatar={summary.avatar ?? null} name={summary.name} seed={summary.package_id} hue={summary.hue ?? null} size={40} />
          <Label color={t.textSecondary} size={14} lineHeight={20} style={{ flexGrow: 1, minWidth: 0 }}>{summary.description || 'No introduction.'}</Label>
        </div>
        <Section title="It brings" lines={packageContents(summary)} testId="inspect-pal-package-contents" />
        <Section title="It asks to" lines={packageAsks(summary)} testId="inspect-pal-package-asks" />
        <Section title="Routines, off until you turn them on" lines={routines} testId="inspect-pal-package-routines" />
        {summary.welcome ? <Section title="Its first words" lines={[summary.welcome]} testId="inspect-pal-package-welcome" /> : null}
        {installed && (
          <Label color={muted(t, 0.8)} size={13} lineHeight={18}>
            {newer
              ? `${installed.name} came from version ${installed.package_version}. Update keeps your edits, its memory and your routine choices.`
              : `${installed.name} already has this version.`}
          </Label>
        )}
        {error != null && <ProblemLine error={error.failure} action={`${error.kind} ${summary.name}`} testId="inspect-pal-package-problem" />}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
          <Button size="lg" variant="ghost" disabled={!!busy} onClick={dismiss}>Cancel</Button>
          {newer && <Button size="lg" variant="secondary" busy={busy === 'update'} disabled={!!busy} testId="inspect-pal-package-update" onClick={() => void run('update')}>{`Update ${installed.name}`}</Button>}
          <Button size="lg" variant={newer ? 'secondary' : 'primary'} busy={busy === 'install'} disabled={!!busy} testId="inspect-pal-package-install" onClick={() => void run('install')}>
            {installed ? 'Install a copy' : 'Install'}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

function MovePalDialog({ pal, machineId }: { pal: Pal; machineId: string | null }) {
  const t = useTheme()
  const facts = useMachineFacts()
  const home = machineId ?? localMachineId() ?? ''
  const targets = moveTargets(facts, home, PALS_TRANSFER_FEATURE)
  const [action, setAction] = useState<PalTransferAction | null>(null)
  const [error, setError] = useState<unknown>(null)
  const name = pal.profile.name || 'this Pal'
  const busy = action?.kind === 'move' ? action.targetId : null
  const move = async (target: { machineId: string; name: string }) => {
    if (busy) return
    setAction({ kind: 'move', name, targetId: target.machineId, targetName: target.name })
    setError(null)
    try {
      await movePal(pal, machineId, target)
    } catch (failure) {
      setError(failure)
    } finally {
      setAction(null)
    }
  }
  const dismiss = () => { if (!busy) closeMovePal() }
  return (
    <Dialog onClose={dismiss} width={480} testId="move-pal">
      <TransferAnnouncer action={action} testId="move-pal-announcer" />
      <DialogHeader
        title={`Move ${name} to another computer`}
        description="Its personality, memory, skills, routines and what it knows about you go along with its latest messages. The earlier conversation stays here as a chat."
        onClose={dismiss}
      />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 12 }}>
        {targets.length === 0 && <Label color={t.textSecondary} size={14} lineHeight={20}>Add another computer to your network to move Pals there.</Label>}
        {targets.map((target) => (
          <div key={target.machineId} testId={`move-pal-target-${target.machineId}`} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 36 }}>
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
              <Label color={target.ready ? t.text : muted(t, 0.6)} size={14} lineHeight={20} truncate>{target.name}</Label>
              {target.reason ? <Label color={muted(t, 0.6)} size={12} lineHeight={16}>{target.reason}</Label> : null}
            </div>
            <Button size="md" variant="secondary" busy={busy === target.machineId} disabled={!target.ready || !!busy} onClick={() => void move(target)}>Move here</Button>
          </div>
        ))}
        {error != null && <ProblemLine error={error} action={`move ${name}`} testId="move-pal-problem" />}
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button size="lg" variant="ghost" disabled={!!busy} onClick={dismiss}>Close</Button>
        </div>
      </div>
    </Dialog>
  )
}

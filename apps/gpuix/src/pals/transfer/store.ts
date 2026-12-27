// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Pal packages and moves on the desktop (#248): export a Pal to a `.kokopal` file, read a package and show what it holds and
// asks for before anything is installed, install it (its routines arrive off) or update the Pal it came from, and move a Pal
// to another computer. Each acts on the computer the Pal lives on (`null` is this computer). The open dialogs are kept here.
import { readFile, stat } from 'node:fs/promises'
import { useSyncExternalStore } from 'react'
import { PAL_PACKAGE_MAX_BYTES, type Pal, type PalPackageSummary } from '../../../../../packages/koko-client/src/types.ts'
import { openThread } from '../../nav/history.ts'
import { saveAppFile } from '../../platform/files.ts'
import { toastProblem } from '../../problems/toast.ts'
import { toast } from '../../shell/toasts.tsx'
import { openPal } from '../store.ts'
import { gapSummary, moveSummary, updateSummary } from './logic.ts'
import { clientOfComputer, localMachineId, openRemotePal, selectComputer } from './remote.ts'

export interface TransferUi {
  /** A package read from a file, shown before it is installed on `machineId`. */
  inspecting: { text: string; summary: PalPackageSummary; machineId: string | null } | null
  exporting: { pal: Pal; machineId: string | null } | null
  moving: { pal: Pal; machineId: string | null } | null
}

let ui: TransferUi = { inspecting: null, exporting: null, moving: null }
const listeners = new Set<() => void>()

function setUi(patch: Partial<TransferUi>) {
  ui = { ...ui, ...patch }
  for (const listener of listeners) listener()
}

export function useTransferUi<T>(select: (s: TransferUi) => T): T {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => select(ui))
}

export const askExportPal = (pal: Pal, machineId: string | null = null) => setUi({ exporting: { pal, machineId } })
export const closeExportPal = () => setUi({ exporting: null })
export const askMovePal = (pal: Pal, machineId: string | null = null) => setUi({ moving: { pal, machineId } })
export const closeMovePal = () => setUi({ moving: null })
export const closeInspect = () => setUi({ inspecting: null })

/** Read a package file (a pick or a drop) and open its inspect sheet. */
export async function inspectPalPackageFile(path: string, machineId: string | null): Promise<void> {
  try {
    const info = await stat(path)
    if (info.size > PAL_PACKAGE_MAX_BYTES) throw new Error('This file is larger than a Pal package can be (12 MB).')
    const text = await readFile(path, 'utf8')
    const summary = await clientOfComputer(machineId).call('pals.packages.inspect', { package: text })
    setUi({ inspecting: { text, summary, machineId } })
  } catch (error) {
    toastProblem(error, { action: 'read the Pal package' })
  }
}

/** Open a Pal on the computer it lives on (`null` is this computer). */
export function openPalOn(machineId: string | null, pal: Pal) {
  if (!machineId || machineId === localMachineId()) void openPal(pal)
  else void openRemotePal(machineId, pal)
}

/** Install the package being inspected as a new Pal, then open it. Throws so the sheet can stay open. */
export async function installInspected(): Promise<void> {
  const current = ui.inspecting
  if (!current) return
  const result = await clientOfComputer(current.machineId).call('pals.packages.install', { package: current.text })
  closeInspect()
  const added = result.routines_added ?? 0
  const lines = [
    result.welcome ?? '',
    added ? `${added === 1 ? 'Its routine is' : `Its ${added} routines are`} off until you turn ${added === 1 ? 'it' : 'them'} on.` : '',
    gapSummary(result.gaps) ?? '',
  ].filter(Boolean)
  toast.success(`Installed ${result.pal.profile.name}`, lines.length ? { description: lines.join(' ') } : undefined)
  openPalOn(current.machineId, result.pal)
}

/** Bring the inspected package's version to the Pal it was installed from. Throws so the sheet can stay open. */
export async function updateFromInspected(): Promise<void> {
  const current = ui.inspecting
  const installed = current?.summary.installed
  if (!current || !installed) return
  const result = await clientOfComputer(current.machineId).call('pals.packages.update', { pal_id: installed.pal_id, package: current.text })
  closeInspect()
  const description = [updateSummary(result.updated, result.kept, result.routines_added), gapSummary(result.gaps)].filter(Boolean).join(' ')
  toast.success(`Updated ${result.pal.profile.name} to ${result.package_version}`, description ? { description } : undefined)
}

/** Export a Pal and save the package where the user chooses. Resolves false when the save panel is dismissed. */
export async function exportPalPackage(host: object | null | undefined, pal: Pal, machineId: string | null, options: { memory: boolean; aboutYou: boolean }): Promise<boolean> {
  const result = await clientOfComputer(machineId).call('pals.packages.export', { pal_id: pal.id, include_memory: options.memory, include_user_context: options.aboutYou })
  const saved = await saveAppFile(host, result.file_name, new TextEncoder().encode(result.package))
  if (!saved) return false
  const description = gapSummary(result.gaps)
  toast.success(`Exported ${pal.profile.name}`, description ? { description } : undefined)
  return true
}

/** Move a Pal from the computer it lives on to `target`, then show it there. Throws so the dialog can say why. */
export async function movePal(pal: Pal, from: string | null, target: { machineId: string; name: string }): Promise<void> {
  const result = await clientOfComputer(from).call('pals.move', { pal_id: pal.id, machine_id: target.machineId, expected_version: pal.version })
  closeMovePal()
  const { title, description } = moveSummary(pal.profile.name, result)
  toast.success(title, description ? { description } : undefined)
  const here = result.machine_id === localMachineId()
  selectComputer(here ? null : result.machine_id)
  if (result.thread_id) openThread(result.thread_id, here ? undefined : result.machine_id)
}

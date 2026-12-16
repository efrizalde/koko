// Background sync for the other computers (#655): a per-device setting, Full
// by default, kept with the rest of the UI state (`shell/persist.ts`) like the
// balancing prefs. This device's choice only; other clients keep their own,
// and a phone or browser (one computer at a time) never sees it.
//
// What a terminal link is here, verified against the shell: terminal output
// (`terminals.subscribe`) is already deferred — only the active tab of a group
// on screen mounts a screen, remembered layouts of off-screen threads mount
// nothing, and the dock follows the selected thread. The one terminal cost a
// background computer paid all the time was `terminal.activity` reports
// (output heartbeats and finished/exited notices for every terminal, pushed
// to every connection). So Light defers exactly that link: a background
// computer's projects, chats and attention keep flowing, its terminal
// reports start when the computer is shown, and its saved terminal tabs
// connect from the layout as they always did once shown. The setting names
// the trade: finish alerts from a computer not opened yet wait until it is.
import { useSyncExternalStore } from 'react'
import type { MachineId } from '../../../../packages/koko-client/src/types.ts'
import { load, save } from '../shell/persist.ts'

export type BackgroundSyncMode = 'full' | 'light'

const KEY = 'koko.machines.backgroundSync'
const listeners = new Set<() => void>()
let mode: BackgroundSyncMode | null = null

/** A saved value reads as Light only when it says so; anything else is Full, the default. */
export function parseBackgroundSyncMode(saved: unknown): BackgroundSyncMode {
  return saved === 'light' ? 'light' : 'full'
}

const read = (): BackgroundSyncMode => {
  if (mode) return mode
  mode = parseBackgroundSyncMode(load<unknown>(KEY, 'full'))
  return mode
}

export function backgroundSyncMode(): BackgroundSyncMode {
  return read()
}

export function useBackgroundSyncMode(): BackgroundSyncMode {
  return useSyncExternalStore(subscribeBackgroundSync, read)
}

export function subscribeBackgroundSync(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setBackgroundSyncMode(next: BackgroundSyncMode) {
  if (read() === next) return
  mode = next
  save(KEY, next)
  for (const listener of listeners) listener()
}

/**
 * Which computers hold a terminal link (their `terminal.activity` reports are
 * followed). Full links every known computer. Light links the computer the
 * user is at and any computer shown since, and never unlinks: switching Full
 * to Light closes no open link, hiding a shown computer keeps its link, and
 * switching back to Full starts only the links Light left out. A computer
 * that connects under Light and was never shown holds no link until shown.
 * A removed computer is forgotten, so re-adding it under Light starts unshown.
 */
export class TerminalLinkGate {
  private currentMode: BackgroundSyncMode
  private readonly known = new Set<MachineId>()
  private readonly shown = new Set<MachineId>()
  private readonly linked = new Set<MachineId>()
  private local: MachineId | undefined

  constructor(mode: BackgroundSyncMode) {
    this.currentMode = mode
  }

  get mode(): BackgroundSyncMode {
    return this.currentMode
  }

  /** The computers connected now, and which one the user is at. */
  setMachines(ids: Iterable<MachineId>, local: MachineId | undefined) {
    const next = new Set(ids)
    for (const id of [...this.known]) {
      if (next.has(id)) continue
      this.known.delete(id)
      this.shown.delete(id)
      this.linked.delete(id)
    }
    for (const id of next) this.known.add(id)
    this.local = local
    this.relink()
  }

  /** Computers on screen now (a pane's thread, a terminal tab in the layout). */
  markShown(ids: Iterable<MachineId>) {
    for (const id of ids) if (this.known.has(id)) this.shown.add(id)
    this.relink()
  }

  setMode(mode: BackgroundSyncMode) {
    this.currentMode = mode
    this.relink()
  }

  /** Whether this computer's terminal reports are followed. */
  isLinked(id: MachineId): boolean {
    return this.linked.has(id)
  }

  /** Every linked computer, for diffing against the links already open. */
  linkedIds(): ReadonlySet<MachineId> {
    return this.linked
  }

  private relink() {
    for (const id of this.known) {
      if (this.currentMode === 'full' || id === this.local || this.shown.has(id)) this.linked.add(id)
    }
  }
}

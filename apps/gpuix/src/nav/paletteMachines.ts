// The palette's machine filter: all machines by default, or one named
// machine, beside the status tabs (`paletteTabs.ts`). Pure logic
// `Palette.tsx` draws: which machines may be chosen, whether a thread
// belongs to the chosen one, how the keyboard steps the choice, and what
// happens when the chosen machine goes away. The search field keeps focus
// throughout, so the choice is stepped by chord, never by tabbing to it.

/** One machine the filter can name, as the palette needs it. */
export interface PaletteMachineOption {
  machineId: string
  name: string
  isLocal: boolean
  offline: boolean
}

/** The chosen scope: `null` is every machine, otherwise one machine id. */
export type PaletteMachineFilter = string | null

export const ALL_PALETTE_MACHINES: PaletteMachineFilter = null

/** The machines worth offering: none with a single machine, where a filter is only chrome. */
export function paletteMachineOptions(machines: readonly PaletteMachineOption[]): PaletteMachineOption[] {
  return machines.length > 1 ? [...machines] : []
}

/** The machine a thread belongs to: its own id, or the local machine when it carries none. */
export function paletteThreadMachineId(ownerMachineId: string | undefined, localMachineId: string | undefined): string | undefined {
  return ownerMachineId ?? localMachineId
}

/** Whether a thread lists under the chosen scope. All machines lists everything. */
export function matchesPaletteMachine(filter: PaletteMachineFilter, ownerMachineId: string | undefined, localMachineId: string | undefined): boolean {
  if (filter === null) return true
  return paletteThreadMachineId(ownerMachineId, localMachineId) === filter
}

/**
 * Whether thread rows name their machine: only while results can span
 * machines, so a single-machine scope (or a single machine) stays quiet.
 * Scope, not the rows that happen to list, so names do not flicker as a
 * query narrows the results to one machine.
 */
export function showPaletteMachineNames(filter: PaletteMachineFilter, options: readonly PaletteMachineOption[]): boolean {
  return filter === null && options.length > 1
}

/** One step through all machines, then each machine in order, wrapping. */
export function nextPaletteMachineFilter(options: readonly PaletteMachineOption[], filter: PaletteMachineFilter, step: 1 | -1): PaletteMachineFilter {
  const scopes: PaletteMachineFilter[] = [null, ...options.map((option) => option.machineId)]
  const at = scopes.indexOf(filter)
  if (at < 0) return step === 1 ? scopes[1] ?? null : scopes[scopes.length - 1] ?? null
  return scopes[(at + step + scopes.length) % scopes.length] ?? null
}

/**
 * The machine step a key means inside the palette: Ctrl+M forward,
 * Ctrl+Shift+M back. The search field keeps focus, so the chord is how a
 * keyboard user reaches the filter, as Ctrl+Tab reaches the status tabs.
 */
export function paletteMachineStep(event: { key?: string; modifiers?: { ctrl?: boolean; shift?: boolean; cmd?: boolean; alt?: boolean } }): 1 | -1 | null {
  const m = event.modifiers
  if (event.key?.toLowerCase() !== 'm' || !m?.ctrl || m.cmd || m.alt) return null
  return m.shift ? -1 : 1
}

export interface PaletteMachineScope {
  filter: PaletteMachineFilter
  /** The chosen machine, when it is still in the list. */
  selected: PaletteMachineOption | null
  /** The chosen machine is listed but not reachable: its saved threads still list. */
  offline: boolean
  /** The chosen machine is no longer listed at all. */
  gone: boolean
}

/**
 * The chosen scope against the machines as they are now. A machine that
 * goes offline or leaves the list keeps the scope (the filter says so and
 * offers the way back to all machines) instead of silently widening it or
 * stranding the palette on an unexplained empty list.
 */
export function paletteMachineScope(filter: PaletteMachineFilter, options: readonly PaletteMachineOption[]): PaletteMachineScope {
  if (filter === null) return { filter, selected: null, offline: false, gone: false }
  const selected = options.find((option) => option.machineId === filter) ?? null
  return { filter, selected, offline: !!selected?.offline, gone: !selected }
}

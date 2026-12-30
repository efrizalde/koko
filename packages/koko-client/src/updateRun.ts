import type { DaemonUpdate, MachineCard, NetworkUpdateAllResult } from './types.ts'

export type UpdatePhase = 'checking' | 'waiting' | 'downloading' | 'installing' | 'restarting' | 'updated' | 'failed' | 'skipped' | 'legacy'
export interface UpdateRow {
  machineId: string
  name: string
  phase: UpdatePhase
  currentVersion: string
  targetVersion?: string
  updateId?: string
  previousId?: string
  startedAt: number
  text: string
  progress?: number
}
export type UpdateRun = Record<string, UpdateRow>
/** Restored runs older than this are not shown as current. */
export const RESTORE_MAX_AGE_MS = 15 * 60 * 1000
const active = new Set<UpdatePhase>(['checking', 'waiting', 'downloading', 'installing', 'restarting'])
export const isUpdating = (row: UpdateRow) => active.has(row.phase)

interface ParsedVersion { core: number[]; pre: (number | string)[] }
function parseVersion(raw: string | null | undefined): ParsedVersion | null {
  const trimmed = raw?.trim().replace(/^v/i, '')
  if (!trimmed) return null
  const [main, ...rest] = trimmed.split('-')
  const core = main!.split('.').map(part => /^\d+$/.test(part) ? Number(part) : NaN)
  if (!core.length || core.some(Number.isNaN)) return null
  const preRaw = rest.join('-')
  const pre = preRaw ? preRaw.split('.').map(part => /^\d+$/.test(part) ? Number(part) : part) : []
  return { core, pre }
}

/** Semver precedence: >0 if a > b, <0 if a < b, 0 if equal, null if either is unparseable. */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseVersion(a), pb = parseVersion(b)
  if (!pa || !pb) return null
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0)
    if (diff !== 0) return diff
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i], y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

const reached = (actual: string | null | undefined, target: string | null | undefined): boolean => {
  if (!actual || !target) return false
  if (actual === target) return true
  const cmp = compareVersions(actual, target)
  return cmp !== null && cmp >= 0
}

const isNewer = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const cmp = compareVersions(a, b)
  return cmp !== null && cmp > 0
}

function newestKnown(machines: readonly MachineCard[]): string | null {
  let newest: string | null = null
  for (const m of machines) {
    for (const candidate of [m.version, m.update?.latest_version, m.update?.target_version]) {
      if (!candidate || !parseVersion(candidate)) continue
      if (!newest || isNewer(candidate, newest)) newest = candidate
    }
  }
  return newest
}

/** Synchronous optimistic feedback precedes the request on every client. */
export function beginUpdate(machines: readonly MachineCard[], now = Date.now(), previous: UpdateRun = {}): UpdateRun {
  const run = { ...previous }
  for (const m of machines) run[m.machine_id] = {
    machineId: m.machine_id, name: m.name, phase: 'checking', currentVersion: m.version ?? '',
    previousId: m.update?.update_id ?? undefined,
    updateId: m.update && ['checking', 'waiting', 'updating', 'restarting'].includes(m.update.status) ? m.update.update_id ?? undefined : undefined,
    startedAt: now, text: 'Checking…',
  }
  return run
}

function progress(row: UpdateRow, update: DaemonUpdate, actualVersion: string, newest: string | null): UpdateRow {
  const targetVersion = update.target_version ?? undefined
  const base = { ...row, updateId: update.update_id ?? undefined, currentVersion: actualVersion, targetVersion: targetVersion ?? row.targetVersion, progress: undefined }
  const expectedTarget = row.targetVersion ?? targetVersion
  switch (update.status) {
    case 'current': {
      if (!targetVersion && row.phase !== 'restarting') return { ...base, phase: 'skipped', text: `Already on ${actualVersion}` }
      const idMatches = !row.updateId || !update.update_id || row.updateId === update.update_id
      const matched = idMatches && !!expectedTarget && reached(actualVersion, expectedTarget)
      return matched ? { ...base, phase: 'updated', text: 'Updated' }
        : { ...base, phase: 'failed', text: 'The requested version did not start. Retry the update.' }
    }
    case 'failed': {
      const targetReached = !!expectedTarget && reached(actualVersion, expectedTarget)
      const restartFalseFail = !!update.latest_version && reached(actualVersion, update.latest_version)
        && (update.message.includes('did not start') || (!!row.currentVersion && isNewer(actualVersion, row.currentVersion)))
      if (targetReached || restartFalseFail) return { ...base, phase: 'updated', text: 'Updated' }
      return { ...base, phase: 'failed', text: 'Unable to finish the update. Retry the update.' }
    }
    case 'unsupported': {
      if (actualVersion && newest && reached(actualVersion, newest)) {
        return { ...base, phase: 'skipped', text: `Already on ${actualVersion}` }
      }
      return { ...base, phase: 'skipped', text: update.message || 'Update from this machine' }
    }
    case 'waiting': return { ...base, phase: 'waiting', text: update.busy_thread ? `Waiting for “${update.busy_thread}”` : 'Waiting for running work' }
    case 'restarting': return { ...base, phase: 'restarting', text: 'Restarting…' }
    case 'updating': {
      const downloading = update.download_percent != null || update.message.startsWith('Downloading')
      return { ...base, phase: downloading ? 'downloading' : 'installing',
        progress: update.download_percent ?? undefined,
        text: downloading ? 'Downloading' : 'Installing' }
    }
    default: return { ...base, phase: 'checking', text: 'Checking…' }
  }
}

/** Presence is authoritative; an offline cached presence never completes or fails a restart. */
export function reconcileUpdates(run: UpdateRun, machines: readonly MachineCard[], now = Date.now()): UpdateRun {
  const next = { ...run }
  const newest = newestKnown(machines)
  for (const machine of machines) {
    const old = next[machine.machine_id]
    // Drop stale completed rows (from an earlier run or before this machine's current version).
    if (old && !isUpdating(old)) {
      const expired = now - old.startedAt > RESTORE_MAX_AGE_MS
      const superseded = !!machine.version && isNewer(machine.version, old.currentVersion)
      if (expired || superseded) delete next[machine.machine_id]
    }
    const current = next[machine.machine_id]
    if (machine.status === 'offline') {
      if (current && !isUpdating(current)) delete next[machine.machine_id]
      continue
    }
    const update = machine.update
    const actualVersion = machine.version || update?.current_version || current?.currentVersion || ''
    // A machine that reached its target (e.g. upgraded from a pre-0.23 daemon without update_id) reads as updated.
    if (!update?.update_id) {
      if (current && update && (update.status === 'unsupported' || update.status === 'current' || update.status === 'failed')) {
        next[machine.machine_id] = progress(current, update, actualVersion, newest)
      } else if (current && isUpdating(current) && current.targetVersion && reached(actualVersion, current.targetVersion)) {
        next[machine.machine_id] = { ...current, currentVersion: actualVersion, phase: 'updated', text: 'Updated', progress: undefined }
      }
      continue
    }
    if (current?.previousId === update.update_id && !current.updateId) continue
    if (current?.phase === 'restarting' && current.updateId !== update.update_id) continue
    // A later attempt observed after navigation starts a fresh target contract.
    const sameAttempt = current && (!current.updateId || current.updateId === update.update_id)
    const row = (sameAttempt ? current : undefined) ?? { machineId: machine.machine_id, name: machine.name, phase: 'checking',
      currentVersion: actualVersion, startedAt: now, text: 'Checking…' }
    next[machine.machine_id] = progress(row, update, actualVersion, newest)
  }
  return next
}

/** Older members keep their honest one-shot answer; acceptance never means completion. */
export function acceptUpdates(run: UpdateRun, result: NetworkUpdateAllResult, machines: readonly MachineCard[]): UpdateRun {
  const next = { ...run }
  for (const id of result.started) {
    const row = next[id]
    if (!row || row.phase !== 'checking' || row.updateId) continue
    const live = machines.find(m => m.machine_id === id)?.features?.includes('update.progress.v1')
    next[id] = { ...row, phase: live ? 'checking' : 'legacy', text: live ? 'Checking…' : 'Update started' }
  }
  for (const skip of result.skipped) {
    const row = next[skip.machine_id]
    if (!row || row.phase !== 'checking' || row.updateId) continue
    const version = machines.find(m => m.machine_id === skip.machine_id)?.version
    next[skip.machine_id] = { ...row, phase: 'skipped', text: skip.reason === 'Already up to date' && version ? `Already on ${version}` : skip.reason }
  }
  return next
}

/**
 * What tapping Update all machines will do, named before it starts (#563): the version change where one is
 * known, a busy machine waiting for its work, and an offline machine whose version is not verified, never
 * counted as up to date.
 */
export function updateAllConfirmation(machines: readonly MachineCard[]): { title: string; message: string; confirm: string } {
  const lines = machines.map(m => {
    const current = m.version || m.update?.current_version || ''
    const latest = m.update?.latest_version || m.update?.target_version || ''
    if (m.status === 'offline') return `${m.name} is offline, so its version is not verified.`
    if (m.status === 'paused') return `${m.name} is paused, so its version is not verified.`
    if (m.update?.busy_thread) return `${m.name} is busy with “${m.update.busy_thread}” and waits for it to finish.`
    if (m.update?.status === 'waiting') return `${m.name} is busy and waits for running work to finish.`
    if (current && latest && isNewer(latest, current)) return `${m.name} updates from ${current} to ${latest}.`
    if (m.update?.status === 'current' && current) return `${m.name} is already on ${current}.`
    return current ? `${m.name} checks for an update. It is on ${current} now.` : `${m.name} checks for an update.`
  })
  const shown = lines.length > 6 ? [...lines.slice(0, 6), `And ${lines.length - 6} more.`] : lines
  const message = [...shown, 'A machine with running work waits for it to finish, then restarts to finish updating.'].join('\n')
  return { title: 'Update all machines?', message, confirm: 'Update all' }
}

export function updateRunSummary(run: UpdateRun, now = Date.now()): string {
  const rows = Object.values(run), busy = rows.filter(isUpdating)
  const failed = rows.filter(r => r.phase === 'failed').length
  if (busy.length) {
    const slowest = busy.reduce((a,b) => a.startedAt <= b.startedAt ? a : b)
    return now - slowest.startedAt >= 180_000 ? `Waiting for ${slowest.name}…` : `Updating ${busy.length} ${busy.length === 1 ? 'machine' : 'machines'}${failed ? ` · ${failed} needs a retry` : '…'}`
  }
  if (failed) return `${failed} ${failed === 1 ? 'machine needs' : 'machines need'} a retry`
  // A skipped machine that was not already current (offline, unsupported) was never verified, so the
  // summary must not read as every machine being up to date (#563).
  const unchecked = rows.filter(r => r.phase === 'skipped' && !r.text.startsWith('Already on ')).length
  if (unchecked) return rows.some(r => r.phase === 'updated' || r.phase === 'legacy')
    ? `Updates finished, ${unchecked} ${unchecked === 1 ? 'machine was' : 'machines were'} not checked`
    : `${unchecked} ${unchecked === 1 ? 'machine was' : 'machines were'} not checked`
  const version = rows[0]?.currentVersion
  if (version && rows.every(r => r.currentVersion === version && (r.phase === 'updated' || r.text === `Already on ${version}`))) return `All machines on ${version}`
  if (rows.some(r => r.phase === 'legacy')) return 'Updates started'
  return rows.some(r => r.phase === 'updated') ? 'Updates finished' : 'No updates needed'
}

export const saveUpdateRun = (run: UpdateRun): string => JSON.stringify({ version: 1, rows: Object.values(run) })
export function restoreUpdateRun(serialized: string | null, now = Date.now()): UpdateRun {
  try {
    const value = JSON.parse(serialized ?? 'null')
    if (value?.version !== 1 || !Array.isArray(value.rows) || value.rows.length > 256) return {}
    const run: UpdateRun = {}
    for (const row of value.rows) {
      if (!row || typeof row.machineId !== 'string' || typeof row.name !== 'string' || typeof row.text !== 'string'
        || typeof row.currentVersion !== 'string' || !Number.isFinite(row.startedAt)
        || ![...active,'updated','failed','skipped','legacy'].includes(row.phase)) return {}
      if ([row.targetVersion, row.updateId, row.previousId].some(v => v !== undefined && typeof v !== 'string')) return {}
      if (row.progress !== undefined && (!Number.isFinite(row.progress) || row.progress < 0 || row.progress > 100)) return {}
      if (row.machineId === '__proto__' || row.machineId === 'constructor') return {}
      if (now - row.startedAt > RESTORE_MAX_AGE_MS || row.startedAt > now + 60_000) continue
      run[row.machineId] = row
    }
    return run
  } catch { return {} }
}

/** One store per client, outside page lifetime. Writes serialize so a slow save cannot overwrite a restart. */
export class UpdateRunStore {
  private run: UpdateRun = {}
  private listeners = new Set<() => void>()
  private writes: Promise<void> = Promise.resolve()
  private touched = new Set<string>()
  private persist?: (value: string) => Promise<void>
  constructor(persist?: (value: string) => Promise<void>) { this.persist = persist }
  get = (): UpdateRun => this.run
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  hydrate(serialized: string | null, now = Date.now()) {
    const saved = restoreUpdateRun(serialized, now)
    for (const id of this.touched) delete saved[id]
    this.publish({ ...saved, ...this.run })
  }
  private publish(next: UpdateRun) {
    if (JSON.stringify(next) === JSON.stringify(this.run)) return
    this.run = next
    for (const fn of this.listeners) fn()
    if (this.persist) {
      const value = saveUpdateRun(next)
      this.writes = this.writes.catch(() => {}).then(() => this.persist!(value))
      // A failure does not crash the client. The next status change retries saving.
      void this.writes.catch(() => {})
    }
  }
  begin(machines: readonly MachineCard[], now = Date.now()) {
    for (const m of machines) this.touched.add(m.machine_id)
    this.publish(beginUpdate(machines, now, this.run))
  }
  reconcile(machines: readonly MachineCard[], now = Date.now()) {
    const next = reconcileUpdates(this.run, machines, now)
    for (const id of Object.keys(next)) if (next[id] !== this.run[id]) this.touched.add(id)
    this.publish(next)
  }
  accept(result: NetworkUpdateAllResult, machines: readonly MachineCard[]) { this.publish(acceptUpdates(this.run, result, machines)) }
  fail(ids: readonly string[]) {
    const next = { ...this.run }
    for (const id of ids) if (next[id]?.phase === 'checking' && !next[id].updateId)
      next[id] = { ...next[id], phase: 'failed', text: 'Unable to start the update. Check the connection and retry.' }
    this.publish(next)
  }
}



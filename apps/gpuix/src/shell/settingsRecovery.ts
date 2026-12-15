// A rejected settings file on this computer, named at startup with a way out (#84). The daemon and
// CLI scope shipped earlier: `kokod --check-settings --json` diagnoses without starting the daemon
// and `kokod --recover-settings --yes` moves the rejected file aside as a timestamped backup and
// writes defaults. This module is the desktop half: when the local daemon exits during startup the
// shell asks for the diagnosis (`daemon.ts`), keeps it here for the startup surface
// (`Connection.tsx`), and runs recovery only after the person confirms there. Nothing here renames
// files itself, so the backup rules (byte-for-byte rename, refuse while a daemon serves the folder,
// credentials and machine identity untouched) stay the daemon's one implementation.
import { execFile } from 'node:child_process'

/** The daemon's structured diagnosis (`kokod --check-settings --json`), values already sanitized. */
export interface SettingsDiagnosis {
  path: string
  status: 'healthy' | 'missing' | 'rejected'
  kind?: 'syntax' | 'invalid_value' | 'validation' | 'io'
  field?: string
  line?: number
  column?: number
  reason: string
  detail?: string
  unknown_keys?: string[]
}

/** A rejected settings file plus what recovery needs: the daemon binary and its data folder. */
export interface SettingsRejection {
  diagnosis: SettingsDiagnosis
  binary: string
  root: string
}

/** Runs one `kokod` settings command; injectable so tests never spawn a real daemon binary. */
export type SettingsCommandRunner = (binary: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

export const runSettingsCommand: SettingsCommandRunner = (binary, args) => new Promise((resolve) => {
  execFile(binary, args, { timeout: 10_000, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? 1 : 0
    resolve({ code, stdout: String(stdout), stderr: String(stderr) })
  })
})

/** Parse `kokod --check-settings --json` output; null for anything that is not a diagnosis. */
export function parseSettingsDiagnosis(text: string): SettingsDiagnosis | null {
  let value: unknown
  try { value = JSON.parse(text) } catch { return null }
  if (!value || typeof value !== 'object') return null
  const d = value as Record<string, unknown>
  if (typeof d.path !== 'string' || typeof d.reason !== 'string') return null
  if (d.status !== 'healthy' && d.status !== 'missing' && d.status !== 'rejected') return null
  return value as SettingsDiagnosis
}

/**
 * The diagnosis when the settings file is rejected, else null. A healthy or missing file, an
 * unreadable one (`io`: recovery by rename is not the fix the daemon advises), and a check that
 * cannot run at all all answer null, so startup keeps its ordinary failure message.
 */
export async function rejectedSettings(binary: string, root: string, run: SettingsCommandRunner = runSettingsCommand): Promise<SettingsRejection | null> {
  const { stdout } = await run(binary, ['--check-settings', '--json', '--data-dir', root]).catch(() => ({ stdout: '' }))
  const diagnosis = parseSettingsDiagnosis(stdout)
  if (!diagnosis || diagnosis.status !== 'rejected' || diagnosis.kind === 'io') return null
  return { diagnosis, binary, root }
}

/** The startup failure in the daemon's own words: which file, why, and the parser detail. */
export class SettingsRejectedError extends Error {
  readonly rejection: SettingsRejection
  constructor(rejection: SettingsRejection) {
    const { diagnosis } = rejection
    super(`Koko cannot start because the settings file ${diagnosis.path} was rejected. ${diagnosis.reason}${diagnosis.detail ? ` Detail: ${diagnosis.detail}` : ''}`)
    this.name = 'SettingsRejectedError'
    this.rejection = rejection
  }
}

/**
 * Back up and reset, after the person confirmed on the startup surface. Resolves with the backup
 * path the daemon reports; rejects with the daemon's own output when recovery refuses (for
 * example a daemon now serves the folder), leaving the file as the daemon left it.
 */
export async function recoverSettings(rejection: SettingsRejection, run: SettingsCommandRunner = runSettingsCommand): Promise<{ backup: string }> {
  const { code, stdout, stderr } = await run(rejection.binary, ['--recover-settings', '--yes', '--data-dir', rejection.root])
  const backup = /^Moved the rejected settings to (.+) and wrote default settings to /m.exec(stdout)?.[1]
  if (code !== 0 || !backup) throw Error((stdout + stderr).trim() || 'Settings recovery did not run. The settings file is unchanged.')
  return { backup }
}

// The current rejection, for the startup surface. Set by the resolver when startup fails this way,
// cleared when a resolve succeeds or recovery completes and the person reconnects.
let current: SettingsRejection | null = null
const listeners = new Set<() => void>()
export const settingsRejection = () => current
export function setSettingsRejection(next: SettingsRejection | null) {
  if (current === next) return
  current = next
  for (const listener of listeners) listener()
}
export function subscribeSettingsRejection(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// Windows temporary-directory variables, settled before anything reads the temp folder
// (`main.tsx` imports this first, ahead of the factory reset's marker check).
//
// Windows resolves the temp folder through `TMP` first, then `TEMP`, so a user who sets only a
// custom `TEMP` is already honored by the app and every child it spawns: an unset or empty `TMP`
// is left exactly as found, never synthesized to a default that would outrank their choice.
// The one broken shape is a `TMP` holding only whitespace: it is defined, so it wins over
// `TEMP`, yet names no folder. Only then, and only when `TEMP` names a usable absolute writable
// folder, is `TMP` pointed at that same folder; any doubt leaves the environment untouched.
// An explicitly set `TMP`, system folder included, is the user's word and is never corrected.
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'

type Env = Record<string, string | undefined>

/** The value of `name` in a Windows environment, whose variable names ignore case. */
function lookup(env: Env, name: string): { key: string; value: string } | undefined {
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toUpperCase() === name) return { key, value }
  }
  return undefined
}

/** Whether `dir` can hold a new folder right now: the only writability probe, blank `TMP` only. */
export function probeWritableDir(dir: string): boolean {
  let probe: string | undefined
  try {
    probe = mkdtempSync(path.join(dir, 'koko-temp-probe-'))
    return true
  } catch {
    return false
  } finally {
    if (probe) try { rmSync(probe, { recursive: true, force: true }) } catch { /* A leftover empty probe folder is harmless. */ }
  }
}

/**
 * Point a whitespace-only Windows `TMP` at a validated `TEMP`, in place. Returns whether `TMP`
 * changed. Every other shape (non-Windows, `TMP` unset, empty, or explicitly set, `TEMP`
 * missing, blank, relative, or unwritable) leaves `env` exactly as found.
 */
export function preserveCustomTemp(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  probe: (dir: string) => boolean = probeWritableDir,
): boolean {
  if (platform !== 'win32') return false
  const tmp = lookup(env, 'TMP')
  if (!tmp || tmp.value === '' || tmp.value.trim() !== '') return false
  const temp = lookup(env, 'TEMP')
  const candidate = temp?.value.trim()
  if (!temp || !candidate || !path.win32.isAbsolute(candidate)) return false
  if (!probe(candidate)) return false
  env[tmp.key] = temp.value
  return true
}

preserveCustomTemp()

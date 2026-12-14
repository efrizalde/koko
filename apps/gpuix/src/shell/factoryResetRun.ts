// The window's half of a factory reset (`factoryReset.ts` holds the erasing): close the other windows, stop this
// computer's daemon, forget saved machine tokens, then start a new copy of the app with the reset request and quit.
// Nothing is erased until this process is gone, so every failure here leaves the user's data as it was.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import type { DaemonInfo } from '../../../../packages/koko-client/src/types.ts'
import { removeCredential } from '../environments/credentials.ts'
import { configDir, localEndpoint } from '../environments/registry.ts'
import { machineCredentials, readMachineRecords } from '../machines/store.ts'
import { quitOtherWindows } from '../windows/registry.ts'
import { appImageMount, daemonRpc, relaunchEnv } from './daemon.ts'
import { activeEnvironment } from './environment.ts'
import { daemonDataDir, RESET_ENV, writeResetMarker } from './factoryReset.ts'

export type ResetPhase = 'windows' | 'daemon' | 'restarting'

/** Only the Koko on this computer can be reset from here: not a daemon reached through `KOKO_URL` or another machine. */
export const canFactoryReset = (env: NodeJS.ProcessEnv = process.env) => activeEnvironment().local && !env.KOKO_URL

/**
 * How to start this app again. A source run (`bun src/main.tsx`, `bun --hot`) repeats its runtime flags and script; an
 * AppImage starts its image, which mounts afresh; a packaged app starts its own executable with no arguments.
 */
export function relaunchCommand(env: NodeJS.ProcessEnv, execPath: string, argv: readonly string[], execArgv: readonly string[], platform: NodeJS.Platform): { command: string; args: string[]; appImage: boolean } {
  if (platform === 'linux' && env.APPIMAGE && appImageMount(env, execPath)) return { command: env.APPIMAGE, args: [], appImage: true }
  const p = platform === 'win32' ? path.win32 : path.posix
  const runtime = p.basename(execPath.toLowerCase(), platform === 'win32' ? '.exe' : '')
  if (runtime === 'bun' || runtime === 'node') return { command: execPath, args: [...execArgv, ...argv.slice(1)], appImage: false }
  return { command: execPath, args: [], appImage: false }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' } }

/**
 * Ask this computer's daemon to shut down and wait for its process to end. Its agents and terminals stop with it. A daemon
 * that answered and is still running after 30 s is ended; a pid file nothing answered for is never acted on.
 */
async function stopDaemon(root: string) {
  let endpoint
  try { endpoint = localEndpoint() } catch { return }
  const info = await daemonRpc<DaemonInfo>(endpoint, 'daemon.info', 3000).catch(() => null)
  if (!info) return
  let named = NaN
  try { named = Number(readFileSync(path.join(root, 'daemon.pid'), 'utf8').trim() || NaN) } catch { /* An older daemon writes no pid file: its port file decides. */ }
  const pid = Number.isInteger(named) && named > 0 ? named : null
  await daemonRpc(endpoint, 'daemon.shutdown', 3000).catch(() => {})
  const stopped = async (ms: number) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (pid ? !alive(pid) : !existsSync(path.join(root, 'daemon.port'))) return true
      await sleep(100)
    }
    return false
  }
  if (await stopped(30_000)) return
  if (pid) { try { process.kill(pid) } catch { /* Gone meanwhile. */ } }
  if (!await stopped(5_000)) throw Error('Koko’s background service didn’t stop. Quit Koko, then try again.')
}

/** Remove the saved tokens of every machine this app knows (Keychain, Credential Manager, Secret Service); best effort. */
async function forgetMachineTokens() {
  let records
  try { records = readMachineRecords(configDir()) ?? [] } catch { return }
  const profiles = new Map(records.map(record => [record.machineId, record.legacyProfileId]))
  const store = machineCredentials({ read: () => Promise.reject(Error('unused')), write: () => Promise.resolve(), remove: removeCredential, legacyProfileOf: id => profiles.get(id) })
  await Promise.race([Promise.all(records.map(record => store.delete(record.machineId))), sleep(8000)])
}

/** Reset Koko on this computer. On success this process exits and a fresh copy starts at onboarding; it returns only by throwing. */
export async function factoryReset(onPhase: (phase: ResetPhase) => void): Promise<never> {
  if (!canFactoryReset()) throw Error('Only the Koko on this computer can be reset from here.')
  onPhase('windows')
  const stayed = await quitOtherWindows(10_000).catch(() => [] as number[])
  if (stayed.length) throw Error('Another Koko window is still open. Close it, then try again.')
  onPhase('daemon')
  await stopDaemon(daemonDataDir())
  await forgetMachineTokens()
  onPhase('restarting')
  const marker = writeResetMarker()
  try {
    const { command, args, appImage } = relaunchCommand(process.env, process.execPath, process.argv, process.execArgv, process.platform)
    const child = spawn(command, args, { detached: true, stdio: 'ignore', cwd: process.cwd(), env: { ...relaunchEnv(process.env, { appImage }), [RESET_ENV]: marker } })
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    child.unref()
  } catch (error) {
    rmSync(marker, { force: true })
    throw Error(`Koko couldn’t restart itself (${(error as Error).message}). Nothing was erased.`)
  }
  process.exit(0)
}

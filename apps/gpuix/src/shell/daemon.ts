// The local shell owns startup, not the WebSocket transport. Mirrors
// desktop/src-tauri/src/lib.rs, including the pre-recovery announcement.
import { safeToRestart, canReuseDaemon, waitForIdle } from './compatibility.ts'
import { existsSync, closeSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { executableName, pathPlan, withPath } from '../platform/os.ts'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Endpoint } from '../../../../packages/koko-client/src/client.ts'
import { PROTOCOL_VERSION, type DaemonActivity, type DaemonDrainReport, type DaemonInfo } from '../../../../packages/koko-client/src/types.ts'
import { normalizeDaemonUrl } from '../../../../packages/koko-client/src/address.ts'
import { compareVersions, endpointCandidates, formatHost } from './platform.ts'
import { rejectedSettings, runSettingsCommand, setSettingsRejection, SettingsRejectedError, type SettingsCommandRunner } from './settingsRecovery.ts'
import { lastStartedVersion, recordStarted, setStartupFailure } from './startupRecovery.ts'

export function desktopVersion() {
  if (process.env.KOKO_GPUIX_VERSION) return process.env.KOKO_GPUIX_VERSION
  const manifest = readFileSync(new URL('../../../../Cargo.toml', import.meta.url), 'utf8')
  const version = /\[workspace\.package\]\s*\nversion\s*=\s*"([^"]+)"/.exec(manifest)?.[1]
  if (!version) throw Error('This build is missing its desktop version')
  return version
}

/**
 * A running AppImage's mount (`$APPDIR`), or null. The mount disappears when the app quits, so neither the daemon, which
 * outlives the app, nor a linked CLI may run from it (`platform/linuxPackage.ts` stages copies outside it).
 */
export function appImageMount(env: NodeJS.ProcessEnv = process.env, execPath?: string) {
  if (!env.APPIMAGE || !env.APPDIR) return null
  const mount = env.APPDIR.replace(/\/+$/, '')
  // Variables inherited from another AppImage's terminal name a mount this process does not run from.
  return execPath === undefined || execPath.startsWith(`${mount}/`) ? mount : null
}
const inMount = (file: string, mount: string | null) => !!mount && (file === mount || file.startsWith(`${mount}/`))

const sameExecutable = (a: string, b: string, platform: NodeJS.Platform) => {
  const resolve = (value: string) => {
    const resolved = path.resolve(value)
    return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved
  }
  return resolve(a) === resolve(b)
}

export function bundledCommand(name: 'koko' | 'kokod', env: NodeJS.ProcessEnv = process.env, execPath = process.execPath, platform: NodeJS.Platform = process.platform) {
  const explicit = env[name === 'koko' ? 'KOKO_BUNDLED_CLI' : 'KOKOD']
  const file = executableName(name, platform)
  const mount = appImageMount(env, execPath)
  const execDir = path.dirname(execPath)
  // On Windows and macOS, `bin/koko` must precede the executable folder because NTFS and default APFS are case-insensitive (`Koko` == `koko`).
  const local = (platform === 'win32' || platform === 'darwin') && name === 'koko'
    ? [path.join(execDir, 'bin', file), path.join(execDir, file)]
    : [path.join(execDir, file), path.join(execDir, 'bin', file)]
  // An AppImage runs only the copies it staged outside its mount (`KOKOD`, `KOKO_BUNDLED_CLI`); a missing copy is an
  // error to show, never a reason to run the mounted file or whatever `kokod` is on PATH.
  const candidates = mount ? [explicit] : [explicit, ...local,
    // Development builds use this checkout's artifacts only.
    fileURLToPath(new URL(`../../../../target/debug/${file}`, import.meta.url)),
    ...(env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, file))]
  return candidates.find((candidate): candidate is string =>
    !!candidate && !inMount(candidate, mount) && !sameExecutable(candidate, execPath, platform) && existsSync(candidate) && statSync(candidate).isFile())
}

/**
 * Variables of this app's own process that mean nothing to the daemon and the agents it starts, and that are wrong for
 * them: an AppImage's mount paths (`APPDIR`, `ARGV0`, `OWD`), the addon and resources of this install, and the
 * locations of the daemon and CLI this app resolved. A daemon started by one install outlives it and is later adopted
 * by another. `KOKO_BUNDLED_CLI` stays when it names a stable file (askpass falls back to it), never a path in the mount.
 */
const APP_INTERNAL_ENV = ['KOKO_GPUIX_RESOURCES', 'NAPI_RS_NATIVE_LIBRARY_PATH', 'KOKO_GPUIX_VERSION', 'KOKO_GPUIX_NATIVE', 'KOKOD', 'KOKO_GPUIX_PACKAGED_DAEMON', 'APPIMAGE', 'APPDIR', 'OWD', 'ARGV0']
export function daemonLaunchEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source }
  const mount = appImageMount(source)
  for (const name of APP_INTERNAL_ENV) delete env[name]
  if (env.KOKO_BUNDLED_CLI && inMount(env.KOKO_BUNDLED_CLI, mount)) delete env.KOKO_BUNDLED_CLI
  return env
}

/** Variables a spawned copy of this app must not inherit, so it resolves its own daemon and CLI (`update.ts`, `windows/registry.ts`). */
export const APP_RESOLVED_ENV = ['KOKOD', 'KOKO_BUNDLED_CLI', 'KOKO_GPUIX_PACKAGED_DAEMON']
/** The AppImage runtime's own variables; a new image sets them for its own mount. */
export const APPIMAGE_ENV = ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']
/** The environment a relaunched or spawned copy of the app starts with: this process's, minus what only that copy can resolve. */
export function relaunchEnv(source: NodeJS.ProcessEnv, options: { appImage?: boolean } = {}): NodeJS.ProcessEnv {
  const env = { ...source }
  for (const name of [...APP_RESOLVED_ENV, ...(options.appImage ? APPIMAGE_ENV : [])]) delete env[name]
  return env
}

/**
 * Whether this process may stop a running local daemon to replace it with
 * `binary`. The packaged app keeps the desktop's restart policy for its own
 * bundled kokod. A development run (bun, a checkout's target/debug/kokod,
 * a KOKOD override) never stops a daemon it did not start: a fresh checkout
 * build is newer than any running daemon, so the policy would replace the
 * user's own daemon. KOKO_ALLOW_DAEMON_RESTART=1 opts in. A Linux AppImage
 * runs its daemon from a copy outside the image (`packaging/entry-linux.ts`),
 * which it names in KOKO_GPUIX_PACKAGED_DAEMON.
 */
export function mayRestartDaemon(binary: string, env: NodeJS.ProcessEnv = process.env, execPath = process.execPath, platform: NodeJS.Platform = process.platform) {
  if (env.KOKO_ALLOW_DAEMON_RESTART === '1') return true
  // Windows paths ignore case and executables end in `.exe` (`bun.exe`, `kokod.exe`).
  const windows = platform === 'win32', p = windows ? path.win32 : path.posix
  const fold = (value: string) => windows ? value.toLowerCase() : value
  const runtime = p.basename(fold(execPath), windows ? '.exe' : '')
  const packaged = env.KOKO_GPUIX_PACKAGED_DAEMON || p.join(p.dirname(execPath), windows ? 'kokod.exe' : 'kokod')
  return runtime !== 'bun' && runtime !== 'node' && fold(p.resolve(binary)) === fold(p.resolve(packaged))
}

/**
 * What this app does with the daemon already running in a data folder.
 *
 * - `restart`: the bundled daemon is newer (a higher version) or speaks a newer protocol than the running one, or it
 *   is the same version but was built after the running daemon started (a reinstall or development rebuild).
 * - `keep`: the same daemon.
 * - `newer-daemon`: the running daemon is a higher version on the same protocol. Another, newer install owns this data
 *   folder (a stale deb or rpm, or an old AppImage copy, beside an update). This app talks to it as it is: stopping it
 *   would kill the agents it runs, and the older binary would run against a store the newer one migrated.
 * - `newer-protocol`: the running daemon speaks a newer protocol than this app can. Nothing is restarted; the app asks
 *   the user to update.
 * An unreadable daemon version restarts, which is the state the shell can vouch for.
 */
export type DaemonPlan = 'keep' | 'restart' | 'newer-daemon' | 'newer-protocol'
export function daemonPlan(info: Pick<DaemonInfo, 'protocol_version' | 'version' | 'started_at'>, version: string, modifiedMs?: number): DaemonPlan {
  if (info.protocol_version > PROTOCOL_VERSION) return 'newer-protocol'
  if (info.protocol_version < PROTOCOL_VERSION) return 'restart'
  let order: number
  try { order = compareVersions(version, info.version) } catch { return info.version === version ? 'keep' : 'restart' }
  if (order > 0) return 'restart'
  if (order < 0) return 'newer-daemon'
  return modifiedMs !== undefined && modifiedMs > Date.parse(info.started_at) ? 'restart' : 'keep'
}
export const daemonNeedsRestart = (info: Pick<DaemonInfo, 'protocol_version' | 'version' | 'started_at'>, version: string, modifiedMs?: number) => daemonPlan(info, version, modifiedMs) === 'restart'
export async function preferredDaemonPort(root: string) {
  for (const name of ['daemon.port', 'desktop.port']) {
    let value: string
    try { value = (await readFile(path.join(root, name), 'utf8')).trim() }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    const port = Number(value)
    if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error(`Invalid port in ${path.join(root, name)}; correct the file before restarting Koko`)
    return port
  }
  return 0
}
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
function processAlive(pid: number) { try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' } }
async function startupLock(root: string, deps: Pick<DaemonDependencies, 'now' | 'sleep'>) {
  const file = path.join(root, '.gpuix-startup-lock'), owner = `${process.pid}:${crypto.randomUUID()}`
  const deadline = deps.now() + 15000
  for (;;) {
    try { await writeFile(file, owner, { flag: 'wx', mode: 0o600 }); return async () => { if (await readFile(file, 'utf8').catch(() => '') === owner) await rm(file, { force: true }) } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    const saved = await readFile(file, 'utf8').catch(() => ''), pid = Number(saved.split(':')[0])
    if (pid > 0 && !processAlive(pid)) { await rm(file, { force: true }); continue }
    if (!(pid > 0)) {
      const modified = await stat(file).then(value => value.mtimeMs, () => deps.now())
      if (deps.now() - modified > 15000) { await rm(file, { force: true }); continue }
    }
    if (deps.now() >= deadline) throw Error('Another Koko window is resolving the local daemon. Wait a moment, then reconnect.')
    await deps.sleep(50)
  }
}

class UnsupportedMethod extends Error {}

/** One authenticated RPC, without a compatible-protocol gate (needed for upgrades). */
export function daemonRpc<T>(endpoint: Endpoint, method: string, timeoutMs = 750, params: object = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint.url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${endpoint.token}` } } as never)
    let settled = false
    const finish = (error?: Error, value?: T) => { if (settled) return; settled = true; clearTimeout(timer); socket.close(); if (error) reject(error); else resolve(value!) }
    const timer = setTimeout(() => finish(Error('The daemon did not respond in time')), timeoutMs)
    socket.onopen = () => socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
    socket.onmessage = event => {
      try {
        const response = JSON.parse(String(event.data))
        if (response.id !== 1) return
        if (response.error?.code === -32601) finish(new UnsupportedMethod(method))
        else finish(response.error ? Error('The daemon rejected the request') : undefined, response.result)
      } catch { finish(Error('The daemon returned an invalid response')) }
    }
    socket.onerror = () => finish(Error('Unable to reach the daemon'))
    socket.onclose = () => finish(Error('The daemon closed the connection'))
  })
}
export interface LocalDaemonOptions { root: string; url?: string; token?: string; binary?: string; version?: string; port?: string; allowRestart?: boolean; compatibility?: unknown }
export interface DaemonDependencies {
  rpc: typeof daemonRpc
  /** `path` is the login-shell PATH lookup started by `prepare()` on a cold start; a launch without it looks it up itself. */
  launch: (binary: string, args: string[], root: string, path?: Promise<string>) => Promise<ChildProcess>
  sleep: typeof sleep
  now: () => number
  /** The login-shell PATH lookup (tests count it); defaults to the memoized `daemonPath`. */
  pathLookup: () => Promise<string>
  platform: NodeJS.Platform
  alive: (pid: number) => boolean
  /** `kokod --check-settings --json`, asked when the daemon exits during startup (#84). */
  settings: SettingsCommandRunner
}

let loginPath: Promise<string> | undefined
/** The PATH the daemon (and the agents it starts) sees: the login shell's on macOS and Linux, the inherited one on Windows (`pathPlan`). */
function daemonPath() {
  return loginPath ??= new Promise<string>(resolve => {
    const plan = pathPlan()
    const fallback = plan.fallback.join(path.delimiter)
    if (!plan.shell) return resolve(fallback)
    execFile(plan.shell.command, plan.shell.args, { timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true }, (error, output) => resolve(!error && output.trim() ? `${output.trim()}${path.delimiter}${fallback}` : fallback))
  })
}
const defaults: DaemonDependencies = {
  rpc: daemonRpc, sleep, now: Date.now, pathLookup: daemonPath, platform: process.platform, alive: processAlive, settings: runSettingsCommand,
  launch: async (binary, args, root, pathLookup) => {
    const log = openSync(path.join(root, 'daemon.log'), 'a', 0o600)
    try {
      const env: NodeJS.ProcessEnv = withPath(daemonLaunchEnv(process.env), await (pathLookup ?? daemonPath()))
      delete env.CARGO_TARGET_DIR
      // kokod runs detached with no console on Windows: every background child it starts uses `no_window`
      // (koko-protocol `process.rs`). It is not hosted by `conhost.exe --headless`, which newer Windows builds
      // close at once when its input is the null device, so the daemon never ran.
      const child = spawn(binary, args, { detached: true, stdio: ['ignore', log, log], env, windowsHide: true })
      // Handle asynchronous spawn failure; never leave an unhandled error event.
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
      child.unref()
      return child
    } finally { closeSync(log) }
  },
}
export function createLocalDaemonResolver(options: LocalDaemonOptions, dependencies: Partial<DaemonDependencies> = {}) {
  const deps = { ...defaults, ...dependencies }
  let watching = false
  // A background retry uses the same per-data-directory startup lock as every
  // window. Recheck the version and drain under that lock before replacing it.
  function watchIdle(endpoint: Endpoint) {
    if (watching) return
    watching = true
    void waitForIdle(() => deps.rpc<DaemonActivity>(endpoint, 'daemon.activity', 5000), deps.sleep, deps.now)
      .then(() => {
        watching = false
        return resolver()
      })
      .catch(error => {
        watching = false
        console.warn('[daemon] Deferred restart will retry on reconnect', error)
      })
  }
  let resolving: Promise<Endpoint> | undefined
  let starting: { endpoint: Endpoint; at: number; child: ChildProcess } | undefined
  const info = (endpoint: Endpoint, timeoutMs?: number) => deps.rpc<DaemonInfo>(endpoint, 'daemon.info', timeoutMs).catch(() => null)
  // A cold local start, decided once before the window is created (#530): no daemon running and no other window
  // starting. The check is synchronous and conservative (any doubt is warm); the startup lock claim makes it
  // atomic across windows, so a second window never starts its own PATH lookup. The lock and the authenticated
  // probe in `resolve()` still decide who actually launches. On a cold start the login-shell PATH lookup starts
  // here, during window setup, and the launch below reuses that same lookup; on Windows there is no lookup to
  // start, but the cold hint still stands for the cached-chat resume (`state.ts`).
  let prepared: { cold: boolean; path?: Promise<string>; unlock?: () => Promise<void> } | undefined
  const readSync = (name: string) => { try { return readFileSync(path.join(options.root, name), 'utf8') } catch { return undefined } }
  /** A daemon is running, or another window is already starting one, as far as the data folder can say. */
  function runningOrStarting(): boolean {
    const pending = readSync('.gpuix-starting.json')
    if (pending) {
      try {
        const { port, pid, at } = JSON.parse(pending) as { port: number; pid: number; at: number }
        if (deps.now() - at < 10000 && at <= deps.now() && Number.isInteger(port) && port > 0 && port < 65536 && pid > 0 && deps.alive(pid)) return true
      } catch { /* a torn announcement proves nothing; the lock and probe still decide */ }
    }
    const pid = Number(readSync('daemon.pid')?.trim())
    if (pid > 0) return deps.alive(pid)
    // An older daemon writes no pid file: its port file is the only sign, and a stale one only costs the overlap.
    return existsSync(path.join(options.root, 'daemon.port'))
  }
  function prepare(): { cold: boolean } {
    if (prepared) return { cold: prepared.cold }
    prepared = { cold: false }
    if (options.url !== undefined) return { cold: false }
    const lockFile = path.join(options.root, '.gpuix-startup-lock')
    try {
      mkdirSync(options.root, { recursive: true })
      if (runningOrStarting()) return { cold: false }
      // Any existing lock is another window starting (or a dead one's, which `resolve()`'s lock wait clears):
      // doubt is warm, and never removing it keeps the claim below atomic between simultaneous windows.
      if (existsSync(lockFile)) return { cold: false }
      const owner = `${process.pid}:${crypto.randomUUID()}`
      let fd: number
      try { fd = openSync(lockFile, 'wx', 0o600) } catch { return { cold: false } }
      try { writeSync(fd, owner) } finally { closeSync(fd) }
      prepared.unlock = async () => { if (await readFile(lockFile, 'utf8').catch(() => '') === owner) await rm(lockFile, { force: true }) }
      // A daemon started outside the lock (a login service, the CLI) may have appeared while claiming it.
      if (runningOrStarting()) return { cold: false }
      prepared.cold = true
      if (deps.platform !== 'win32') prepared.path = deps.pathLookup()
      return { cold: true }
    } catch { return { cold: false } }
  }
  // A daemon that exits during startup may have rejected the settings file: ask it to name the
  // file and reason, and keep that for the startup surface's recovery offer (#84). Any other exit
  // keeps the ordinary message.
  async function startupExit(binary: string | undefined, message: string): Promise<never> {
    const rejection = binary ? await rejectedSettings(binary, options.root, deps.settings).catch(() => null) : null
    if (rejection) { setSettingsRejection(rejection); throw new SettingsRejectedError(rejection) }
    throw Error(message)

  }
  async function resolve(): Promise<Endpoint> {
    if (starting && deps.now() - starting.at < 10000) {
      if (starting.child.exitCode !== null || starting.child.signalCode !== null) { starting = undefined; await startupExit(options.binary ?? bundledCommand('kokod'), 'kokod exited during startup. Check daemon.log and reconnect.') }
      return starting!.endpoint
    }
    starting = undefined
    const { root } = options
    const configured = options.url !== undefined
    // Separate GPUIX window processes share startup ownership. An announcement
    // may precede daemon.port while the existing daemon recovers its agents.
    if (!configured) {
      try {
        const pending = JSON.parse(await readFile(path.join(root, '.gpuix-starting.json'), 'utf8')) as { port: number; pid: number; at: number; version?: string }
        if (pending.version === (options.version ?? desktopVersion()) && deps.now() - pending.at < 10000 && pending.at <= deps.now() && Number.isInteger(pending.port) && pending.port > 0 && pending.port < 65536 && pending.pid > 0 && deps.alive(pending.pid)) return { url: `ws://127.0.0.1:${pending.port}/ws`, token: (await readFile(path.join(root, 'daemon.token'), 'utf8')).trim() }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
    }
    let endpoint: Endpoint | undefined
    if (configured) {
      if (!options.token) throw Error('Set KOKO_TOKEN for the daemon configured by KOKO_URL')
      endpoint = { url: normalizeDaemonUrl(options.url!), token: options.token }
    } else {
      try {
        const port = await preferredDaemonPort(root)
        if (port) {
          // A daemon already running may listen on IPv6 loopback or one specific address.
          const listen = await readFile(path.join(root, 'daemon.listen'), 'utf8').catch(() => undefined)
          const bound = endpointCandidates(listen, port).find(candidate => candidate.port === port) ?? endpointCandidates(undefined, port)[0]!
          endpoint = { url: `ws://${formatHost(bound.host)}:${bound.port}/ws`, token: (await readFile(path.join(root, 'daemon.token'), 'utf8')).trim() }
        }
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    // A busy local daemon or a slow first frame (software rendering) can miss the quick probe. Starting a second
    // daemon then fails on the held port, so ask once more, patiently; nothing listening still fails at once.
    const existing = endpoint && (await info(endpoint) ?? (configured ? null : await info(endpoint, 5000)))
    if (configured) {
      if (!existing) throw Error('The daemon configured by KOKO_URL is not reachable or rejected the configured token')
      if (existing.protocol_version !== PROTOCOL_VERSION) throw Error('This computer runs a different version of Koko. Update Koko on both, then reconnect')
      return endpoint!
    }
    const binary = options.binary ?? bundledCommand('kokod')
    if (!binary) throw Error(appImageMount(process.env, process.execPath)
      ? 'Koko couldn’t copy its daemon out of the AppImage. Make ~/.local/share/koko-gpuix writable or free some disk space, then reopen the app.'
      : 'kokod not found next to the app or on PATH. Install the daemon, then reconnect.')
    const version = options.version ?? desktopVersion()
    const port = options.port === undefined ? await preferredDaemonPort(root) : Number(options.port)
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Set KOKO_PORT to a port between 0 and 65535')
    await mkdir(root, { recursive: true })
    if (port) await writeFile(path.join(root, 'desktop.port'), String(port))
    if (existing) {
      const plan = daemonPlan(existing, version, statSync(binary).mtimeMs)
      if (plan === 'keep') return endpoint!
      if (plan === 'newer-protocol') throw Error(`A newer Koko is running in ${root} (kokod ${existing.version}). Update this copy of Koko, or quit the newer one and reopen this app.`)
      if (plan === 'newer-daemon') {
        console.error(`[daemon] ${root}: keeping kokod ${existing.version}, newer than this app's ${version}; update this copy of Koko`)
        return endpoint!
      }
      if (!(options.allowRestart ?? mayRestartDaemon(binary))) {
        if (existing.protocol_version !== PROTOCOL_VERSION) throw Error(`The daemon in ${root} uses another protocol. Restart it yourself, or set KOKO_ALLOW_DAEMON_RESTART=1 to let this development build replace it.`)
        console.error(`[daemon] ${root}: keeping kokod ${existing.version} (this development build does not restart daemons it did not start; set KOKO_ALLOW_DAEMON_RESTART=1 to allow it)`)
        return endpoint!
      }
      // The installer leaves kokod alive. Reattach to its sessions until an idle launch
      // can replace it. A zero-wait drain closes admission across the check/shutdown race.
      const activity = await deps.rpc<DaemonActivity>(endpoint!, 'daemon.activity', 5000).catch(() => null)
      const idle = safeToRestart(activity)
      let settled = false
      let canDrain = true
      if (idle) {
        try {
          const report = await deps.rpc<DaemonDrainReport>(endpoint!, 'daemon.drain', 5000, { timeout_ms: 0, reason: 'a desktop update' })
          settled = report.settled === true
        } catch (error) {
          // An idle snapshot alone cannot rule out a newly admitted turn.
          // Keep a compatible legacy service until it exits on its own.
          if (error instanceof UnsupportedMethod) canDrain = false
          else await deps.rpc(endpoint!, 'daemon.drain_cancel', 2000).catch(() => {})
        }
      }
      if (!settled) {
        const compatible = existing.version === version
          ? existing.protocol_version === PROTOCOL_VERSION
          : canReuseDaemon(version, existing, options.compatibility)
        if (!compatible) throw Error('Koko needs to restart its background service. Reconnect once running work finishes.')
        if (canDrain) watchIdle(endpoint!)
        return endpoint!
      }
      try {
        await deps.rpc(endpoint!, 'daemon.shutdown', 2000)
      } catch (error) {
        await deps.rpc(endpoint!, 'daemon.drain_cancel', 2000).catch(() => {})
        throw error
      }
      const deadline = deps.now() + 30000
      while (existsSync(path.join(root, 'daemon.port')) || existsSync(path.join(root, 'daemon.listen')) || await info(endpoint!)) {
        if (deps.now() >= deadline) throw Error('The old daemon is still shutting down; wait for its agents to close, then reconnect')
        await deps.sleep(50)
      }
    }
    const id = `${process.pid}-${crypto.randomUUID()}`, announcement = path.join(root, `.desktop-startup-${id}.json`)
    const child = await deps.launch(binary, ['--data-dir', root, '--port', String(port), '--desktop-startup-id', id], root, prepared?.path)
    try {
      const deadline = deps.now() + 10000
      while (deps.now() < deadline) {
        try {
          const data = JSON.parse(await readFile(announcement, 'utf8')) as { port: number; protocol_version: number }
          if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) throw Error('kokod announced an invalid startup port')
          if (data.protocol_version !== PROTOCOL_VERSION) throw Error('The bundled daemon uses an incompatible protocol. Update this installation.')
          const token = (await readFile(path.join(root, 'daemon.token'), 'utf8')).trim()
          if (!token) throw Error('kokod did not publish an authentication token')
          const endpoint = { url: `ws://127.0.0.1:${data.port}/ws`, token }
          await writeFile(path.join(root, 'desktop.port'), String(data.port))
          starting = { endpoint, at: deps.now(), child }
          if (child.pid) await writeFile(path.join(root, '.gpuix-starting.json'), JSON.stringify({ port: data.port, pid: child.pid, at: starting.at, version }), { mode: 0o600 })
          return endpoint
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
        if (child.exitCode !== null || child.signalCode !== null) await startupExit(binary, 'kokod exited before announcing its startup endpoint. Check daemon.log and reconnect.')
        await deps.sleep(10)
      }
      throw Error('kokod did not announce its startup endpoint in time. Check daemon.log and reconnect.')
    } finally { await rm(announcement, { force: true }) }
  }
  const resolver = () => resolving ??= (async () => {
    if (options.url !== undefined) return resolve()
    await mkdir(options.root, { recursive: true })
    // The first resolve reuses the lock `prepare()` claimed before the window existed; later ones lock as usual.
    const held = prepared?.unlock
    if (prepared) prepared.unlock = undefined
    const unlock = held ?? await startupLock(options.root, deps)
    try {
      const endpoint = await resolve()
      setSettingsRejection(null)
      setStartupFailure(null)
      // The last version that started is what the recovery surface offers to go back to (#343).
      await recordStarted(options.root, options.version ?? desktopVersion()).catch(error => console.warn('[daemon] Could not record the started version', error))
      return endpoint
    } catch (error) {
      // A rejected settings file has its own recovery offer; any other failed start gets the recovery surface.
      if (!(error instanceof SettingsRejectedError)) setStartupFailure({ version: options.version ?? desktopVersion(), error: error instanceof Error ? error.message : String(error), at: deps.now(), lastStarted: lastStartedVersion(options.root) })
      throw error
    } finally { await unlock() }
  })().finally(() => { resolving = undefined })
  return Object.assign(resolver, { prepare })
}

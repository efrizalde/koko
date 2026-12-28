// Bun counterpart of desktop/src-tauri/src/remote.rs. Never passes secrets in argv.
import { problemSentence } from '../problems/sentence.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { createServer, connect } from 'node:net'
import path from 'node:path'
import { bootstrapPlan, networkBootstrapPlan, compareVersions, describeEndpoint, endpointCandidates, parseSshTarget, sshConfigHosts, sshConfigLine, tunnelPlan, type CommandPlan, type SshConfig } from '../shell/platform.ts'
import type { EnvironmentProfile } from './registry.ts'
import { inspectHostKey, refusedHostKey } from './hostKeys.ts'

export type BootstrapStep = 'connect' | 'install' | 'start' | 'pair'
export interface BootstrapProgress { step: BootstrapStep; state: 'running' | 'done' | 'failed'; detail?: string }
export interface BootstrapInput {
  id?: string; name: string; target: string; data_dir?: string
  /** Network setup only probes/connects automatically; installing requires an explicit button. */
  network_setup?: 'connect' | 'install'
  expectedIdentity?: string
}
export class MissingDaemon extends Error {
  constructor() { super('Koko is not installed. Choose Install and connect to install its daemon and CLI.'); this.name = 'MissingDaemon' }
}
export interface BootstrapResult { machineId: string; name: string; networkEnabled?: boolean }
export type SavedSsh = NonNullable<EnvironmentProfile['ssh']>
export const toConfig = (ssh: SavedSsh): SshConfig => ({ target: ssh.target, port: ssh.port, remotePort: ssh.remote_port, localPort: ssh.local_port, dataDir: ssh.data_dir ?? undefined, remoteHost: ssh.remote_host ?? undefined })
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** A glob in any part of an Include path, as ssh expands it: `*` and `?` within one path segment, matches sorted. */
async function expandInclude(pattern: string): Promise<string[]> {
  const parts = pattern.split(/[\\/]/), root = path.isAbsolute(pattern) ? path.parse(pattern).root : ''
  let found = [root || '.']
  for (const part of parts.filter((item, index) => item || index === 0).slice(root ? 1 : 0)) {
    if (!/[*?]/.test(part)) { found = found.map(dir => path.join(dir, part)); continue }
    const escaped = part.replace(/[.+^$(){}|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')
    const match = new RegExp('^' + escaped + '$')
    const next: string[] = []
    for (const dir of found) next.push(...(await readdir(dir).catch(() => [])).filter(name => match.test(name) && !name.startsWith('.')).sort().map(name => path.join(dir, name)))
    found = next
  }
  return found
}
/** Host aliases from an ssh_config and every file it includes, the way ssh reads them: relative Include paths
 * resolve from ~/.ssh (or /etc/ssh for the system file), `~` is the home folder, a quoted path keeps its spaces,
 * one line can name several files, and nesting stops at ssh's own depth of 16. An include that names a file which
 * cannot be read is listed in `skipped` instead of vanishing; a glob that matches nothing is not an error, as in ssh. */
export async function readSshConfigHosts(file = path.join(homedir(), '.ssh/config'), home = homedir()) {
  const hosts = new Set<string>(), skipped: string[] = [], seen = new Set<string>()
  const base = path.resolve(file).startsWith(path.resolve('/etc/ssh')) ? '/etc/ssh' : path.join(home, '.ssh')
  const visit = async (current: string, depth: number, included: boolean) => {
    if (depth > 16 || seen.has(current)) return
    seen.add(current)
    let text: string
    try { text = await readFile(current, 'utf8') } catch { if (included) skipped.push(current); return }
    for (const host of sshConfigHosts(text)) hosts.add(host)
    for (const line of text.split('\n')) {
      const parsed = sshConfigLine(line)
      if (parsed?.key !== 'include') continue
      for (const value of parsed.values) {
        const expanded = value.replace(/^~(?=$|[\\/])/, home)
        const pattern = path.isAbsolute(expanded) ? expanded : path.join(base, expanded)
        const matches = /[*?]/.test(pattern) ? await expandInclude(pattern) : [pattern]
        for (const match of matches) await visit(match, depth + 1, true)
      }
    }
  }
  await visit(file, 0, false)
  return { hosts: [...hosts], skipped }
}
export async function listSshHosts(file?: string) { return (await readSshConfigHosts(file)).hosts }
/** `explain_ssh_failure` in remote.rs, word for word. */
export function explain(target: string, code: number | null, stderr: string) {
  const host = target.split('@').at(-1) ?? target, detail = stderr.trim()
  if (/sh.*(not found|not recognized)|not recognized.*sh/i.test(detail)) return 'This SSH account uses a Windows shell. Install Koko from a release archive after verifying its detached signature with a separately trusted key, configure a persistent Windows service, then add its pairing invitation. Automatic Windows SSH installation is not supported.'
  // The port never connecting and the handshake stalling after it connected need different fixes, so they read differently.
  const connect = /connect to host (\S+) port (\d+): (.+)/.exec(detail)
  if (connect && /timed out|No route to host|Network is unreachable/i.test(connect[3]!)) return `${connect[1]} port ${connect[2]} never answered. Check the address, and that no firewall or security group blocks that port`
  if (connect && /refused/i.test(connect[3]!)) return `${connect[1]} refused the connection on port ${connect[2]}. Check that SSH runs there and listens on that port`
  if (/timed out during banner exchange/i.test(detail)) return `${target} accepted the connection, but its SSH service did not answer in time. The service may be down or overloaded`
  if (/kex_exchange_identification|Connection closed by .* port \d+|Connection reset by/i.test(detail)) return `${target} closed the connection before SSH could start. Its SSH service may be restarting, or it does not accept this address`
  if (detail.includes('Permission denied')) return `SSH could not sign in to ${target} without a password. Copy your key there with \`ssh-copy-id ${target}\` or load it in ssh-agent, then try again`
  if (/Could not resolve hostname|Name or service not known/.test(detail)) return `Unable to resolve ${host}. Check the address`
  if (/REVOKED HOST KEY/.test(detail)) return `The SSH host key for ${host} is revoked. Koko will not connect to it`
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(detail)) return `The SSH host key for ${host} changed. Check the machine, then add it over SSH to compare fingerprints`
  if (/Host key verification failed/.test(detail)) return `Koko has not trusted the SSH host key for ${host} yet. Add the machine over SSH to check its fingerprint`
  if (/Connection refused|timed out|No route to host/.test(detail)) return `Unable to reach ${target} over SSH. Check that the machine is on and its SSH port is open`
  const last = detail.split('\n').reverse().find(line => line.trim())?.trim() ?? ''
  if (code === 255) return last ? `SSH to ${target} failed: ${last}` : `SSH to ${target} failed`
  if (!last) return code === null ? `The command on ${target} was killed by a signal` : `The command on ${target} exited with status ${code} and no output`
  return `${target}: ${last}`
}
/** Bounded stdout/stderr, timeout and process-owned cleanup. stdout may hold the bootstrap token. */
export function runSsh(plan: CommandPlan, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(Error('SSH setup was canceled.'))
  const target = plan.args.at(-2) ?? 'the machine'
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.KOKO_SSH ?? plan.command, plan.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let output = '', detail = '', overflow = false, settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (error: Error | null) => { if (settled) return; settled = true; signal?.removeEventListener('abort', abort); clearTimeout(timer); if (error) reject(error); else resolve(output) }
    const abort = () => { child.kill('SIGTERM'); finish(Error('SSH setup was canceled.')) }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) { abort(); return }
    const timeoutMs = plan.timeoutMs ?? 45000
    timer = setTimeout(() => { child.kill('SIGTERM'); finish(Error(`${target} did not answer within ${Math.round(timeoutMs / 1000)} seconds`)) }, timeoutMs)
    child.stdout.on('data', chunk => { output += String(chunk); if (output.length > 1024 * 1024) { overflow = true; child.kill() } })
    child.stderr.on('data', chunk => { detail = (detail + String(chunk)).slice(-8192) })
    child.once('error', () => finish(Error('Start ssh; install OpenSSH and make sure `ssh` is on PATH')))
    // `exit` can arrive before the last stdout chunk; wait for the pipe to end. A
    // ControlPersist master that kept a pipe open must not hold the step, so cap it.
    const ended = new Promise<void>(done => { child.stdout.once('end', done); child.stdout.once('close', done) })
    child.once('exit', code => {
      void Promise.race([ended, delay(500)]).then(() => {
        if (overflow) finish(Error('The SSH command returned too much output.'))
        // A refused host key becomes a question the person answers in the app, with the fingerprint ssh was shown.
        else if (code === 255 && refusedHostKey(detail)) void inspectHostKey(plan.args.slice(0, -2), target, signal).then(problem => finish(problem ?? Error(explain(target, code, detail))), (error: unknown) => finish(error instanceof Error ? error : Error(explain(target, code, detail))))
        else if (code !== 0) finish(Error(explain(target, code, detail)))
        else finish(null)
      })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(plan.stdin)
  })
}
export async function freeTunnelPort(preferred = 0): Promise<number> {
  const bind = (port: number) => new Promise<number>((resolve, reject) => { const server = createServer(); server.once('error', reject); server.listen(port, '127.0.0.1', () => { const address = server.address(); server.close(() => resolve(typeof address === 'object' && address ? address.port : 0)) }) })
  try { if (preferred) return await bind(preferred) } catch { /* taken: any free port */ }
  return bind(0)
}
async function accepts(port: number) {
  return new Promise<boolean>(resolve => { const socket = connect(port, '127.0.0.1'); const done = (ok: boolean) => { socket.destroy(); resolve(ok) }; socket.setTimeout(1000, () => done(false)); socket.once('error', () => done(false)); socket.once('connect', () => done(true)) })
}
/** remote.rs `TunnelStatus`: the keeper's view, read by `waitReady`. */
type TunnelStatus = { state: 'starting' } | { state: 'ready' } | { state: 'failed'; error: string }
interface Tunnel { config: SavedSsh; port: number; child?: ChildProcess; stopped: boolean; status: TunnelStatus; wake?: () => void; retry?: ReturnType<typeof setTimeout> }
const tunnels = new Map<string, Tunnel>()
export function stopSshTunnel(id: string) { const tunnel = tunnels.get(id); if (!tunnel) return; tunnel.stopped = true; clearTimeout(tunnel.retry); tunnel.wake?.(); tunnel.child?.kill(); tunnels.delete(id) }
export function stopSshTunnels(except?: string) { for (const id of tunnels.keys()) if (id !== except) stopSshTunnel(id) }
/** For checks: the tunnel's state and its ssh child, so a test can cut the connection. */
export const sshTunnelState = (id: string) => { const tunnel = tunnels.get(id); return tunnel && { port: tunnel.port, status: tunnel.status, pid: tunnel.child?.pid } }
process.once('exit', () => stopSshTunnels())
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { stopSshTunnels(); process.exit(0) })

/** remote.rs `spawn_tunnel`: `ssh -N -L`, resolved once the local port accepts (ssh listens only after it authenticated). */
async function spawnTunnel(tunnel: Tunnel): Promise<ChildProcess> {
  const { config, port } = tunnel
  const plan = tunnelPlan({ ...toConfig(config), localPort: port })
  const child = spawn(process.env.KOKO_SSH ?? plan.command, plan.args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  tunnel.child = child
  let detail = '', exit: { code: number | null } | null = null
  child.stderr?.on('data', chunk => { detail = (detail + String(chunk)).slice(-8192) })
  const exited = new Promise<void>(done => { child.once('error', () => { exit ??= { code: null }; done() }); child.once('exit', code => { exit ??= { code }; done() }) })
  const deadline = Date.now() + 30000
  for (;;) {
    if (exit) { await Promise.race([new Promise(done => child.stderr?.once('end', done)), delay(200)]); throw Error(explain(config.target, (exit as { code: number | null }).code, detail)) }
    if (tunnel.stopped) { child.kill(); throw Error('The SSH connection was closed.') }
    if (await accepts(port)) return child
    if (Date.now() >= deadline) { child.kill(); await exited; throw Error(`The SSH tunnel to ${config.target} did not open within 30 seconds`) }
    await Promise.race([exited, delay(150)])
  }
}
/** remote.rs `keep_tunnel`: one tunnel on a fixed local port, respawned with 1–30 s backoff until stopped,
 * so the saved `ws://127.0.0.1:<port>/ws` address stays valid across network changes and sleep. */
async function keepTunnel(tunnel: Tunnel) {
  let backoff = 1000
  while (!tunnel.stopped) {
    try {
      const child = await spawnTunnel(tunnel)
      tunnel.status = { state: 'ready' }; backoff = 1000
      await new Promise<void>(done => { if (child.exitCode !== null || child.signalCode !== null) done(); else child.once('exit', () => done()) })
      if (tunnel.stopped) return
      console.warn(`[ssh] tunnel to ${tunnel.config.target} ended; reconnecting`)
      tunnel.status = { state: 'starting' }
    } catch (error) {
      if (tunnel.stopped) return
      tunnel.status = { state: 'failed', error: problemSentence(error, { action: 'keep the SSH tunnel open' }) }
    }
    await new Promise<void>(done => { tunnel.wake = done; tunnel.retry = setTimeout(done, backoff) })
    backoff = Math.min(30000, backoff * 2)
  }
}
/** remote.rs `wait_ready`. */
async function waitReady(tunnel: Tunnel): Promise<number> {
  const deadline = Date.now() + 35000
  for (;;) {
    if (tunnel.stopped) throw Error('The SSH connection was closed.')
    if (tunnel.status.state === 'ready') return tunnel.port
    if (tunnel.status.state === 'failed') throw Error(tunnel.status.error)
    if (await accepts(tunnel.port)) return tunnel.port
    if (Date.now() >= deadline) throw Error('The SSH tunnel did not open in time')
    await delay(150)
  }
}
/** remote.rs `ensure_tunnel`: make sure this environment's tunnel is up and return its local port.
 * ControlMaster cannot own the forward (`tunnelPlan` turns multiplexing off for it). */
export async function ensureSshTunnel(id: string, config: SavedSsh): Promise<number> {
  const existing = tunnels.get(id)
  if (existing && existing.config.target === config.target && existing.config.port === config.port && existing.config.remote_port === config.remote_port && existing.config.remote_host === config.remote_host) return waitReady(existing)
  stopSshTunnel(id)
  const tunnel: Tunnel = { config, port: 0, stopped: false, status: { state: 'starting' } }
  tunnels.set(id, tunnel)
  tunnel.port = await freeTunnelPort(config.local_port)
  void keepTunnel(tunnel)
  return waitReady(tunnel)
}
export interface Machine { os?: string; arch?: string; kokod?: string; version?: string; curl?: string; port?: string; listen?: string; token?: string }
export const parseProbe = (output: string): Machine => Object.fromEntries(output.trim().split('\n').map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1).trim()] }))
export interface BootstrapDependencies {
  run: typeof runSsh
  tunnel: typeof ensureSshTunnel
  stop: typeof stopSshTunnel
  info: (port: number, token: string) => Promise<{ version: string; hostname: string; environment_id: string }>
  shutdown: (port: number, token: string) => Promise<void>
  pair: (port: number, token: string, input: BootstrapInput, ssh: SavedSsh, identity: string) => Promise<BootstrapResult>
  version: string
  releaseTag?: string
  signal?: AbortSignal
  sleep?: typeof delay
}
/** Dependencies make the complete process/network boundary verifiable without any SSH target. */
export async function bootstrapSsh(input: BootstrapInput, report: (progress: BootstrapProgress) => void, deps: BootstrapDependencies) {
  if (!input.name.trim() || input.name.trim().length > 80) throw Error('Enter an environment name of 1–80 characters')
  const target = parseSshTarget(input.target), id = input.id ?? crypto.randomUUID()
  const ssh: SavedSsh = { ...target, remote_port: 4173, local_port: 0, data_dir: input.data_dir?.trim() || undefined }
  const config = () => toConfig(ssh)
  const plans = () => input.network_setup
    ? networkBootstrapPlan({ ...config(), localPort: ssh.local_port || 1 }, deps.version, deps.releaseTag)
    : bootstrapPlan({ ...config(), localPort: ssh.local_port || 1 }, process.env.KOKO_REMOTE_INSTALL_URL, deps.version, deps.releaseTag)
  const sleep = deps.sleep ?? delay
  const tried: string[] = []
  const noteTried = (host: string, port: number) => { const label = describeEndpoint(host, port); if (!tried.includes(label)) tried.push(label) }
  let step: BootstrapStep = 'connect'
  const progress = (state: BootstrapProgress['state'], detail?: string) => { if (state !== 'failed') deps.signal?.throwIfAborted(); report({ step, state, detail }) }
  const probe = async () => parseProbe(await deps.run(plans().probe))
  const abort = () => deps.stop(id)
  deps.signal?.addEventListener('abort', abort, { once: true })
  try {
    progress('running'); let machine = await probe(); progress('done', `${machine.os ?? ''} ${machine.arch ?? ''}`.trim())
    if (input.network_setup && !['Linux', 'Darwin'].includes(machine.os ?? '')) throw Error('Automatic SSH setup supports Linux and macOS. On Windows, install a release archive after verifying its detached signature with a separately trusted key, configure a persistent service, then add its pairing invitation.')
    if (input.network_setup === 'connect' && !machine.kokod) throw new MissingDaemon()
    step = 'install'
    let installed = false
    const outdated = !input.network_setup && !!machine.version && compareVersions(machine.version, deps.version) < 0
    if (!machine.kokod || outdated) {
      progress('running')
      if (machine.curl !== '1') throw Error(`curl is not installed on ${ssh.target}; install it and try again`)
      await deps.run(plans().installIfMissingOrOlder)
      installed = true
      const previous = machine; machine = await probe()
      if (!machine.kokod) throw Error(`The installer finished but kokod is not on PATH for non-interactive shells on ${ssh.target}`)
      if (outdated && previous.token && previous.port) {
        const bound = endpointCandidates(previous.listen, Number(previous.port))[0]!
        ssh.remote_port = bound.port; ssh.remote_host = bound.host; noteTried(bound.host, bound.port)
        try {
          const port = await deps.tunnel(id, ssh)
          await deps.shutdown(port, previous.token)
          for (let attempt = 0; attempt < 80; attempt++) {
            try { await deps.info(port, previous.token) } catch { break }
            await sleep(250)
          }
        } finally { deps.stop(id) }
      }
      deps.signal?.throwIfAborted()
      progress('done', outdated ? `Updated kokod ${previous.version ?? '?'} to ${machine.version ?? ''}` : `Installed kokod ${machine.version ?? ''}`.trim())
    } else progress('done', `kokod ${machine.version ?? ''} is installed`.trim())
    step = 'start'; progress('running', 'Checking daemon service'); ssh.remote_port = Number(machine.port) || 4173
    // Like remote.rs, a tunnel that cannot open fails the step; only an unanswered daemon falls through to starting it.
    // Probe the address the daemon actually bound (IPv6 loopback, one specific address, a
    // wildcard), or both loopbacks when an older daemon recorded no listen address. A tunnel
    // that cannot open at all is an SSH failure and fails the step; only an unanswered daemon
    // moves on to the next candidate, then to starting the daemon.
    const reachable = async () => {
      deps.signal?.throwIfAborted()
      if (!machine.token || !machine.port) return null
      for (const candidate of endpointCandidates(machine.listen, Number(machine.port))) {
        ssh.remote_port = candidate.port; ssh.remote_host = candidate.host; noteTried(candidate.host, candidate.port)
        const port = await deps.tunnel(id, ssh)
        try { return await deps.info(port, machine.token) } catch { deps.stop(id) }
      }
      return null
    }
    // A newly installed daemon always gets a persistent service, even if a process
    // happened to answer during installation. Never report nohup as persistent setup.
    if (installed && input.network_setup) { progress('running'); await deps.run(plans().startIfUnreachable) }
    let info = await reachable()
    if (!info) {
      deps.stop(id); progress('running'); await deps.run(plans().startIfUnreachable)
      for (let attempt = 0; attempt < 30 && !info; attempt++) { await sleep(1000); deps.signal?.throwIfAborted(); machine = await probe(); info = await reachable() }
    }
    if (!info || !machine.token) throw Error(`kokod did not start on ${ssh.target}${tried.length ? ` (tried ${tried.join(', ')})` : ''}. Check ${ssh.data_dir ?? '~/.koko'}/daemon.log there`)
    progress('done', `kokod ${info.version} on ${info.hostname}`)
    step = 'pair'; progress('running'); ssh.local_port = await deps.tunnel(id, ssh)
    deps.signal?.throwIfAborted()
    const profile = await deps.pair(ssh.local_port, machine.token, { ...input, id }, ssh, info.environment_id)
    progress('done'); return profile
  } catch (error) { deps.stop(id); progress('failed', problemSentence(error, { action: 'set up this machine' })); throw error } finally { deps.signal?.removeEventListener('abort', abort) }
}

// SSH host-key trust (#214). Every connection runs with strict checking against Koko's own store and the
// person's known_hosts, so ssh itself matches hashed names, [host]:port entries, patterns, negation and
// @revoked markers. When ssh refuses a key, this module reads why, shows the fingerprint, and records trust
// only in Koko's store, bound to the fingerprint the person confirmed. Their own known_hosts is never written.
import { spawn } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { chmod, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sshHostKeyStore, sshOptionPath } from '../shell/platform.ts'

export type HostKeyState = 'unknown' | 'changed' | 'revoked'
/** A key already on record for the host, from Koko's store or from the person's own known_hosts. */
export interface RecordedKey { type: string; fingerprint: string; source: 'koko' | 'yours' }

/** ssh refused the host key. `options` and `destination` repeat the connection for the trust step. */
export class HostKeyProblem extends Error {
  constructor(readonly state: HostKeyState, readonly host: string, readonly type: string, readonly fingerprint: string,
    readonly recorded: RecordedKey[], readonly options: string[], readonly destination: string, readonly algorithm?: string) {
    super(state === 'unknown' ? `Koko has not trusted the SSH host key for ${host} yet. Add the machine over SSH to check its fingerprint.`
      : state === 'changed' ? `The SSH host key for ${host} changed. Check the machine, then add it over SSH to compare fingerprints.`
        : `The SSH host key for ${host} is revoked. Koko will not connect to it.`)
    this.name = 'HostKeyProblem'
  }
}

/** ssh's own words for a refused host key, at any log level. */
export const refusedHostKey = (stderr: string) => /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|host key is known for/i.test(stderr)

/** `ssh-keygen -l` form: SHA256 of the key blob, base64 without padding. */
export const fingerprintOf = (base64Key: string) => `SHA256:${createHash('sha256').update(Buffer.from(base64Key, 'base64')).digest('base64').replace(/=+$/, '')}`

interface Entry { marker?: string; hosts: string; type: string; key: string }
function parseEntry(line: string): Entry | null {
  const fields = line.trim().split(/\s+/)
  if (!fields[0] || fields[0].startsWith('#')) return null
  const marker = fields[0].startsWith('@') ? fields.shift() : undefined
  const [hosts, type, key] = fields
  return hosts && type && key ? { marker, hosts, type, key } : null
}
/** A host field names `host` exactly, in plain or hashed (`|1|salt|hash`) form. Patterns are left to ssh. */
function names(hosts: string, host: string) {
  return hosts.split(',').some(pattern => {
    const hashed = /^\|1\|([^|]+)\|([^|]+)$/.exec(pattern)
    if (hashed) return createHmac('sha1', Buffer.from(hashed[1]!, 'base64')).update(host).digest('base64') === hashed[2]
    return pattern.toLowerCase() === host.toLowerCase()
  })
}

/** Reads the store. A missing store is empty; one that exists but cannot be read fails, so every host does not turn "unknown". */
export async function readHostKeyStore(file = sshHostKeyStore()) {
  try { return await readFile(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw Error(`Koko cannot read its SSH host key list at ${file}. Fix its permissions, then try again.`)
  }
}

/** Reads ssh's verbose refusal. Null when ssh did not refuse a host key (it connected, or failed earlier). */
export async function readRefusal(stderr: string, options: string[], destination: string, store = sshHostKeyStore()): Promise<HostKeyProblem | null> {
  const offered = /Server host key: (\S+) (SHA256:[A-Za-z0-9+/]+)/.exec(stderr)
  const algorithm = /kex: host key algorithm: (\S+)/.exec(stderr)?.[1]
  const revoked = /host key for (\S+) is marked as revoked/i.exec(stderr)
  const changed = /Host key for (\S+) has changed/.exec(stderr)
  const unknown = /No \S+ host key is known for (\S+) and/.exec(stderr)
  const host = revoked?.[1] ?? changed?.[1] ?? unknown?.[1]
  if (!offered || !host) return null
  const recorded: RecordedKey[] = []
  if (changed && !revoked) {
    for (const [, file, line] of stderr.matchAll(/Offending \S+ key in (.+):(\d+)/g)) {
      const entry = parseEntry((await readFile(file!, 'utf8').catch(() => '')).split('\n')[Number(line) - 1] ?? '')
      if (!entry || entry.marker) continue
      const key = { type: entry.type, fingerprint: fingerprintOf(entry.key), source: path.resolve(file!) === path.resolve(store) ? 'koko' as const : 'yours' as const }
      if (!recorded.some(item => item.fingerprint === key.fingerprint)) recorded.push(key)
    }
  }
  return new HostKeyProblem(revoked ? 'revoked' : changed ? 'changed' : 'unknown', host, offered[1]!, offered[2]!, recorded, options, destination, algorithm)
}

/** Nothing below logs in: every sign-in method is off and multiplexing cannot reuse an existing session. */
const NO_SIGN_IN = ['-o', 'BatchMode=yes', '-o', 'PubkeyAuthentication=no', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-o', 'GSSAPIAuthentication=no', '-o', 'HostbasedAuthentication=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']

function runQuiet(args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Error('SSH setup was canceled.')); return }
    const child = spawn(process.env.KOKO_SSH ?? 'ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let stderr = ''
    const abort = () => child.kill('SIGTERM')
    const timer = setTimeout(abort, 20000)
    signal?.addEventListener('abort', abort, { once: true })
    child.stderr.on('data', chunk => { if (stderr.length < 65536) stderr += String(chunk) })
    child.once('error', () => { clearTimeout(timer); reject(Error('Start ssh; install OpenSSH and make sure `ssh` is on PATH')) })
    child.once('close', () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); if (signal?.aborted) reject(Error('SSH setup was canceled.')); else resolve(stderr) })
  })
}

/** After ssh refused a key: ask again verbosely, without signing in, to learn the offered key and why it was refused. */
export async function inspectHostKey(options: string[], destination: string, signal?: AbortSignal) {
  // ssh keeps the first value it reads for an option, so these overrides go first.
  const stderr = await runQuiet(['-o', 'LogLevel=DEBUG1', ...NO_SIGN_IN, ...options, destination, 'true'], signal)
  const problem = await readRefusal(stderr, options, destination)
  if (problem && problem.state !== 'revoked') await readHostKeyStore()
  return problem
}

/** Records the key the person confirmed. The machine is asked for its key again and must show the same fingerprint. */
export async function trustHostKey(problem: HostKeyProblem, signal?: AbortSignal) {
  if (problem.state === 'revoked') throw problem
  const dir = await mkdtemp(path.join(tmpdir(), 'koko-host-key-'))
  try {
    const seen = path.join(dir, 'seen')
    await runQuiet(['-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${sshOptionPath(seen)}`, '-o', `GlobalKnownHostsFile=${sshOptionPath(path.join(dir, 'none'))}`,
      '-o', 'HashKnownHosts=no', '-o', 'CheckHostIP=no', '-o', 'UpdateHostKeys=no', ...(problem.algorithm ? ['-o', `HostKeyAlgorithms=${problem.algorithm}`] : []),
      ...NO_SIGN_IN, ...problem.options, problem.destination, 'true'], signal)
    const entry = (await readFile(seen, 'utf8').catch(() => '')).split('\n').map(parseEntry).find(item => item && fingerprintOf(item.key) === problem.fingerprint)
    if (!entry) throw Error(`${problem.host} showed a different key this time, so nothing was saved. Check the machine, then try again.`)
    signal?.throwIfAborted()
    await recordHostKey(entry.hosts, entry.type, entry.key)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

/** One writer at a time across windows and processes. A lock left behind by a crash expires after 30 seconds. */
async function withStoreLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  for (let attempt = 0; ; attempt++) {
    try { await (await open(lock, 'wx', 0o600)).close(); break } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0)
      if (age > 30000) { await rm(lock, { force: true }); continue }
      if (attempt >= 40) throw Error('Another Koko window is saving SSH host keys. Try again.')
      await new Promise(done => setTimeout(done, 50))
    }
  }
  try { return await action() } finally { await rm(lock, { force: true }) }
}

/** Replaces the host's entry for this key type, keeps every other line and every marker, and writes atomically, readable only by the person. */
export async function recordHostKey(host: string, type: string, key: string, file = sshHostKeyStore()) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await withStoreLock(file, async () => {
    const kept = (await readHostKeyStore(file)).split('\n').filter(line => {
      const entry = parseEntry(line)
      return line.trim() && !(entry && !entry.marker && entry.type === type && names(entry.hosts, host))
    })
    const temp = `${file}.${process.pid}.tmp`
    try {
      await writeFile(temp, [...kept, `${host} ${type} ${key}`].join('\n') + '\n', { mode: 0o600 })
      await chmod(temp, 0o600)
      await rename(temp, file)
    } catch (error) { await rm(temp, { force: true }); throw error }
  })
}

// Bun-side platform seams. Mirrors desktop/src-tauri/src/{remote,cli}.rs.
// All inputs are explicit: tests never inspect ~/.ssh, PATH or installed apps.
// `environments/ssh.ts` executes the SSH plans (bootstrap, tunnel keeper).
import { lstat, mkdir, readlink, realpath, symlink, unlink } from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { desktopConfigDir } from '../platform/os.ts'
import remoteInstaller from '../../../../scripts/install-remote.sh' with { type: 'text' }

export interface SshTarget { target: string; port?: number }
export interface SshConfig extends SshTarget { remotePort: number; localPort: number; dataDir?: string; /** The address the remote daemon actually listens on, when discovery learned it. */ remoteHost?: string }
export interface CommandPlan { command: string; args: string[]; stdin?: string; timeoutMs?: number }
export const UPDATE_MANIFEST_URL = 'https://github.com/efrizalde/koko/releases/latest/download/latest.json'

export function parseSshTarget(input: string): SshTarget {
  let target = input.trim().replace(/^ssh:\/\//, '').replace(/\/+$/, '')
  if (!target) throw Error('Enter the machine as user@host')
  // A bracketed IPv6 literal, with an optional user and SSH port: user@[::1]:2222.
  const bracketed = /^(?:([a-z\d_.][a-z\d_.-]*)@)?\[([^\]]+)\](?::(\d+))?$/i.exec(target)
  if (bracketed) {
    if (isIP(bracketed[2]!) !== 6) throw Error('Enter the machine as user@host, or user@[ipv6-address] for an IPv6 literal')
    const port = bracketed[3] === undefined ? undefined : Number(bracketed[3])
    if (port !== undefined && (port < 1 || port > 65535)) throw Error('Enter an SSH port between 1 and 65535')
    return { target: `${bracketed[1] ? `${bracketed[1]}@` : ''}[${bracketed[2]!.toLowerCase()}]`, ...(port ? { port } : {}) }
  }
  if (target.includes('[') || target.includes(']')) throw Error('Enter the machine as user@host, or user@[ipv6-address] for an IPv6 literal')
  let port: number | undefined
  const match = /^(.*):(\d+)$/.exec(target)
  if (match) {
    target = match[1]!
    port = Number(match[2])
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Enter an SSH port between 1 and 65535')
  }
  if (!target || !target.split('@').every((part) => /^[a-z\d_.][a-z\d_.-]*$/i.test(part)) || target.split('@').length > 2) throw Error('Enter the machine as user@host, using only letters, digits, dots, dashes and underscores')
  return { target, ...(port ? { port } : {}) }
}

/** One ssh_config line as ssh splits it: `Key value`, `Key=value`, double-quoted values kept whole (a path with
 * spaces), a `#` outside quotes ends the line. Keywords compare case-insensitively, so they come back lowercase. */
export function sshConfigLine(line: string): { key: string; values: string[] } | null {
  const tokens: string[] = []
  let current = '', quoted = false, open = false, equals = false
  for (const char of line) {
    if (char === '"') { quoted = !quoted; open = true; continue }
    if (!quoted && char === '#') break
    // The one `=` between keyword and value is a separator, with or without spaces around it.
    const separator = char === '=' && !equals && tokens.length + (open ? 1 : 0) === 1
    if (separator) equals = true
    if (!quoted && (/\s/.test(char) || separator)) { if (open) tokens.push(current); current = ''; open = false; continue }
    current += char; open = true
  }
  if (open) tokens.push(current)
  const [key, ...values] = tokens
  return key ? { key: key.toLowerCase(), values } : null
}
/** Host aliases a person can pick. Wildcard and negated patterns are not choices. */
export function sshConfigHosts(text: string): string[] {
  const hosts = new Set<string>()
  for (const line of text.split('\n')) {
    const parsed = sshConfigLine(line)
    if (parsed?.key !== 'host') continue
    for (const host of parsed.values) {
      try { hosts.add(parseSshTarget(host).target) } catch { /* A pattern, not a host. */ }
    }
  }
  return [...hosts]
}

/** The destination as ssh itself wants it: an IPv6 literal without its brackets. */
export const sshDestination = (target: string) => target.replace(/\[([^\]]+)\]$/, '$1')
export interface ListenAddress { host: string; port: number; family: 4 | 6 }
/** A recorded listen address (`daemon.listen`): `127.0.0.1:4173`, `[::1]:4173`, `192.168.1.2:4173`. IP literals only. */
export function parseListenAddress(value: string | undefined): ListenAddress | undefined {
  const text = value?.trim()
  if (!text) return undefined
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(text)
  const plain = bracketed ? undefined : /^(\d+\.\d+\.\d+\.\d+):(\d+)$/.exec(text)
  const host = (bracketed?.[1] ?? plain?.[1])?.toLowerCase(), port = Number(bracketed?.[2] ?? plain?.[2])
  const family = host ? isIP(host) : 0
  if (!host || (family !== 4 && family !== 6) || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { host, port, family }
}
export const formatHost = (host: string) => isIP(host) === 6 ? `[${host}]` : host
export const describeEndpoint = (host: string, port: number) => `IPv${isIP(host)} ${formatHost(host)}:${port}`
/**
 * The addresses worth probing for a daemon, in order. A recorded listen address names the one
 * address that answers (a wildcard maps to its own family's loopback, with the other family
 * behind it for dual-stack wildcards). Without one, probe IPv4 loopback, then IPv6 loopback.
 */
export function endpointCandidates(listen: string | undefined, fallbackPort: number): ListenAddress[] {
  const bound = parseListenAddress(listen)
  const at = (host: string, port: number): ListenAddress => ({ host, port, family: isIP(host) as 4 | 6 })
  if (!bound) return [at('127.0.0.1', fallbackPort), at('::1', fallbackPort)]
  if (bound.host === '0.0.0.0') return [at('127.0.0.1', bound.port)]
  if (bound.host === '::') return [at('::1', bound.port), at('127.0.0.1', bound.port)]
  return [bound]
}
export const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const portNumber = (value: number) => { if (!Number.isInteger(value) || value < 1 || value > 65535) throw Error('Choose a port between 1 and 65535'); return value }
const publishedVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-dev\.(0|[1-9]\d*)|-nightly\.[0-9]{8}\.[1-9]\d*)?$(?![\s\S])/
function sshReleaseTag(version: string, tag = `v${version}`) {
  const matching = version.includes('-nightly.')
    ? tag === `nightly-v${version}`
    : version.includes('-dev.')
      ? tag === `v${version}`
      : tag === `v${version}` || tag === `release-v${version}` || tag === `nightly-v${version}`
  if (!publishedVersion.test(version) || !matching) {
    throw Error('Use a published Koko version and its matching release tag for remote setup.')
  }
  return tag
}
/** Koko's own SSH host keys (#214). The person's ~/.ssh/known_hosts stays read-only to Koko. */
export const sshHostKeyStore = () => process.env.KOKO_SSH_KNOWN_HOSTS ?? path.join(desktopConfigDir(), 'ssh_known_hosts')
/** A path inside an ssh `-o` value: quoted for spaces, forward slashes for Windows OpenSSH. */
export const sshOptionPath = (file: string) => `"${file.replaceAll('\\', '/')}"`
/** ssh checks Koko's store beside the system lists and the person's own file; a match in any of them is trusted. */
const knownHostsFiles = () => [sshOptionPath(sshHostKeyStore()), ...(process.platform === 'win32' ? [] : ['/etc/ssh/ssh_known_hosts', '/etc/ssh/ssh_known_hosts2'])].join(' ')
/** Strict host-key checking everywhere: a first-seen or changed key is refused and the person confirms it in the app. */
export function sshArguments(config: SshTarget): string[] {
  const parsed = parseSshTarget(config.target)
  if (parsed.port) throw Error('Pass the SSH port separately')
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `GlobalKnownHostsFile=${knownHostsFiles()}`, '-o', 'UpdateHostKeys=no', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'LogLevel=ERROR', ...(config.port !== undefined ? ['-p', String(portNumber(config.port))] : [])]
}
export function remoteScript(config: SshConfig, script: string, timeoutMs: number): CommandPlan {
  const data = config.dataDir ? shellQuote(config.dataDir) : '"$HOME/.koko"'
  const repo = process.env.KOKO_REPO
  if (repo && !/^[a-z\d_.-]+\/[a-z\d_.-]+$/i.test(repo)) throw Error('KOKO_REPO must be an owner/repository name')
  return { command: 'ssh', args: [...sshArguments(config), sshDestination(config.target), 'sh'], timeoutMs,
    stdin: `PATH="$HOME/.cargo/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; export PATH\nKOKO_DATA_DIR=${data}; export KOKO_DATA_DIR\n${repo ? `KOKO_REPO=${shellQuote(repo)}; export KOKO_REPO\n` : ""}${script}\n` }
}
export function tunnelPlan(config: SshConfig): CommandPlan {
  const remoteHost = config.remoteHost?.trim().toLowerCase() || '127.0.0.1'
  if (!isIP(remoteHost)) throw Error('The saved remote address is not an IP address. Add the machine again.')
  return { command: 'ssh', args: [...sshArguments(config), '-o', 'ExitOnForwardFailure=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-N', '-L', `127.0.0.1:${portNumber(config.localPort)}:${formatHost(remoteHost)}:${portNumber(config.remotePort)}`, sshDestination(config.target)] }
}

/** Trusted network setup embeds the verified installer and pins it to the desktop release.
 * Like every SSH command, its probes require a previously trusted host key and never prompt. */
export function networkBootstrapPlan(config: SshConfig, version: string, releaseTag?: string) {
  const tag = sshReleaseTag(version, releaseTag)
  return {
    probe: remoteScript(config, PROBE_SCRIPT, 45000),
    installIfMissingOrOlder: remoteScript(config, `set -- --version ${shellQuote(tag)}\n${remoteInstaller}`, 600000),
    startIfUnreachable: remoteScript(config, `set -- --service-only --port ${portNumber(config.remotePort)}\n${remoteInstaller}`, 60000),
  }
}

export function bootstrapPlan(config: SshConfig, installer?: string, version?: string, releaseTag?: string) {
  if (installer) throw Error('Remote installer URLs are not supported. Provision a release public key on the remote machine.')
  const tag = version ? sshReleaseTag(version, releaseTag) : undefined
  return {
    probe: remoteScript(config, PROBE_SCRIPT, 45000),
    installIfMissingOrOlder: remoteScript(config, `${tag ? `set -- --version ${shellQuote(tag)}\n` : ''}${remoteInstaller}`, 600000),
    startIfUnreachable: remoteScript(config, START_SCRIPT.replaceAll('{port}', String(portNumber(config.remotePort))), 60000),
    tunnel: tunnelPlan(config),
  }
}

/** Read-only manifest check. Installing a signed GPUIX artifact is not available yet. */
export async function checkRelease(currentVersion: string, fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const response = await fetcher(UPDATE_MANIFEST_URL, { signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw Error(`Unable to check for updates (${response.status}). Try again.`)
  const data: unknown = await response.json()
  if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string') throw Error('The update manifest is incomplete. Try again later.')
  const newer = compareVersions(data.version, currentVersion) > 0
  return { version: data.version, newer, notes: 'notes' in data && typeof data.notes === 'string' ? data.notes : '', installable: false as const }
}
function versionParts(value: string) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(value.trim())
  if (!match) throw Error('The release version is invalid')
  return { core: match.slice(1, 4).map(Number), pre: match[4]?.split('.') ?? [] }
}
/**
 * Semver precedence: `0.21.0-dev.2` sorts after `0.20.x` and before `0.21.0`, and `dev.10` after `dev.9`
 * (numeric identifiers compare as numbers). Build metadata (`+…`) is ignored.
 */
export function compareVersions(a: string, b: string) {
  const left = versionParts(a), right = versionParts(b)
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i]! - right.core[i]!
  // A release is newer than any of its prereleases.
  if (!left.pre.length || !right.pre.length) return right.pre.length - left.pre.length
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i]!, y = right.pre[i]!
    if (x === y) continue
    const numeric = /^\d+$/
    if (numeric.test(x) && numeric.test(y)) return Number(x) - Number(y)
    if (numeric.test(x) !== numeric.test(y)) return numeric.test(x) ? -1 : 1
    return x < y ? -1 : 1
  }
  return left.pre.length - right.pre.length
}

export interface CliPaths { bundled: string; target: string }
/** macOS/Linux symlink install. No admin escalation, PATH edit, or implicit path. */
export async function cliStatus({ bundled, target }: CliPaths) {
  if (!path.isAbsolute(bundled) || !path.isAbsolute(target)) throw Error('Choose absolute paths for the bundled command and installation target')
  const source = await realpath(bundled)
  let installed = false, occupied = false
  try { occupied = true; installed = await realpath(target) === source }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; try { await lstat(target); occupied = true } catch (missing) { if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw missing; occupied = false } }
  return { bundled: source, target, installed, occupied }
}
export async function installCli(paths: CliPaths) {
  const status = await cliStatus(paths)
  if (status.installed) return status
  if (status.occupied) throw Error('A different command already exists at this path. Choose another location.')
  await mkdir(path.dirname(paths.target), { recursive: true })
  // symlink is exclusive: a concurrent creator cannot be overwritten.
  await symlink(status.bundled, paths.target)
  return cliStatus(paths)
}
export async function uninstallCli(paths: CliPaths) {
  if (!path.isAbsolute(paths.bundled) || !path.isAbsolute(paths.target)) throw Error('Choose absolute paths for the bundled command and installation target')
  const stat = await lstat(paths.target).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
  if (!stat) return
  if (!stat.isSymbolicLink()) throw Error('This command is not a link installed by Koko')
  const linked = path.resolve(path.dirname(paths.target), await readlink(paths.target))
  if (linked !== await realpath(paths.bundled)) throw Error('This command belongs to another installation')
  await unlink(paths.target)
}

// Kept in step with desktop/src-tauri/src/remote.rs. Scripts are plan data only.
const PROBE_SCRIPT = String.raw`
set -u
printf 'os=%s\n' "$(uname -s)"
printf 'arch=%s\n' "$(uname -m)"
if command -v kokod >/dev/null 2>&1; then
  printf 'kokod=%s\n' "$(command -v kokod)"
  printf 'version=%s\n' "$(kokod --version 2>/dev/null | awk '{print $NF}')"
fi
command -v curl >/dev/null 2>&1 && echo curl=1
[ -f "$KOKO_DATA_DIR/daemon.port" ] && printf 'port=%s\n' "$(cat "$KOKO_DATA_DIR/daemon.port")"
[ -f "$KOKO_DATA_DIR/daemon.listen" ] && printf 'listen=%s\n' "$(cat "$KOKO_DATA_DIR/daemon.listen")"
[ -f "$KOKO_DATA_DIR/daemon.token" ] && printf 'token=%s\n' "$(cat "$KOKO_DATA_DIR/daemon.token")"
exit 0
`

const START_SCRIPT = String.raw`set -eu
mkdir -p "$KOKO_DATA_DIR"
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  unit="$HOME/.config/systemd/user/kokod.service"
  if [ ! -f "$unit" ]; then
    mkdir -p "$(dirname "$unit")"
    cat > "$unit" <<UNIT
[Unit]
Description=Koko agent daemon

[Service]
ExecStart=$(command -v kokod) --bind 127.0.0.1 --port {port} --data-dir $KOKO_DATA_DIR
WorkingDirectory=%h
Environment="PATH=$PATH"
Restart=on-failure
RestartSec=5
KillSignal=SIGINT
TimeoutStopSec=30
OOMPolicy=continue

[Install]
WantedBy=default.target
UNIT
  fi
  # Units written before OOMPolicy=continue stop the daemon and every agent when one agent runs out of memory.
  if ! grep -Eq '^OOMPolicy=' "$unit" && ! grep -Eqs '^OOMPolicy=' "$unit.d"/*.conf; then
    mkdir -p "$unit.d"
    printf '[Service]\nOOMPolicy=continue\n' > "$unit.d/oom.conf"
  fi
  systemctl --user daemon-reload
  systemctl --user enable --now kokod >/dev/null 2>&1 || systemctl --user restart kokod
  command -v loginctl >/dev/null 2>&1 && loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
else
  nohup kokod --bind 127.0.0.1 --port {port} --data-dir "$KOKO_DATA_DIR" >>"$KOKO_DATA_DIR/daemon.log" 2>&1 </dev/null &
fi
`

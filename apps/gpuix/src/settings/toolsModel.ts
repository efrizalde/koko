// Settings › Tools (#202): the MCP gateway's servers (#201). Everything here is pure, so the page's order,
// wording and form checks are tested without a window (`toolsModel.test.ts`).
import type { McpGatewayFoundServer, McpGatewayOperation, McpGatewayProcess, McpGatewayServer, McpGatewayServerView, McpGatewayValue, ProjectId, ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { PROVIDER_DISPLAY_NAME } from '../../../../packages/koko-client/src/types.ts'

/** The harnesses that receive gateway tools. Pi lists only Koko's own tools and Antigravity uses one global entry. */
export const GATEWAY_HARNESSES: ProviderKind[] = ['claude-code', 'codex', 'opencode', 'cursor', 'grok-build', 'muse', 'omp', 'acp']

export type Tone = 'normal' | 'warning' | 'danger'

/** Servers that need the person come first: a missing token, then a failure, then the rest by name. */
export function serverOrder(views: readonly McpGatewayServerView[]): McpGatewayServerView[] {
  const rank = (view: McpGatewayServerView) => needsAttention(view) && view.status.state !== 'failed' ? 0 : view.status.state === 'failed' ? 1 : 2
  return [...views].sort((a, b) => rank(a) - rank(b) || a.server.name.localeCompare(b.server.name))
}

/** A server's state in a few words, without opening its sheet, and the one fix its row offers. */
export function serverStatus(view: McpGatewayServerView, gatewayOn: boolean): { line: string; tone: Tone; fix: 'add_token' | 'check' | null } {
  const { status, server } = view
  const missing = status.missing_secrets ?? []
  const variables = status.missing_variables ?? []
  // A missing secret and a missing environment variable are different fixes, so the line
  // names each kind. The row itself opens the sheet; no second button for the variable case.
  if (missing.length && variables.length) return { line: `Needs secret ${missing.join(', ')} and environment variable ${variables.join(', ')}. Use Add token to enter the secret, and set the variable for Koko or add a default.`, tone: 'warning', fix: 'add_token' }
  if (missing.length) return { line: `Needs ${missing.join(', ')}. Use Add token to enter the value.`, tone: 'warning', fix: 'add_token' }
  if (variables.length) return { line: `Needs environment variable${variables.length > 1 ? 's' : ''} ${variables.join(', ')}. Set ${variables.length > 1 ? 'them' : 'it'} for Koko, or press the row to add a default.`, tone: 'warning', fix: null }
  if (!gatewayOn) return { line: 'Off while the gateway is off.', tone: 'normal', fix: null }
  if (server.enabled === false) return { line: 'Turned off.', tone: 'normal', fix: null }
  switch (status.state) {
    case 'connected': {
      const count = status.tools?.length ?? 0
      const left = status.omitted_tools?.length ?? 0
      const tools = `Running, ${count} ${count === 1 ? 'tool' : 'tools'}`
      return { line: left ? `${tools}. ${left} left out of agents’ lists.` : `${tools}.`, tone: 'normal', fix: null }
    }
    case 'needs_sign_in': return { line: status.problem ?? 'The server refused Koko’s credentials.', tone: 'warning', fix: 'add_token' }
    case 'failed': return { line: status.problem ?? 'It didn’t start.', tone: 'danger', fix: 'check' }
    case 'off': return { line: 'Turned off.', tone: 'normal', fix: null }
    default: return status.stopped_idle
      ? { line: 'Stopped because no thread used it for a while. It starts again when a thread needs it.', tone: 'normal', fix: 'check' }
      : { line: 'Starts when a thread that may use it begins a turn.', tone: 'normal', fix: 'check' }
  }
}

/** How the server runs, for the row's second line: the command or the address. */
export function transportSummary(server: McpGatewayServer): string {
  const transport = server.transport
  if (transport.kind === 'http') return transport.url
  return [transport.command, ...(transport.args ?? [])].join(' ')
}

/** A saved server the person has to act on: a missing value, a refused sign-in, or a failed start. */
export function needsAttention(view: McpGatewayServerView): boolean {
  return view.status.state === 'needs_sign_in' || view.status.state === 'failed' || !!view.status.missing_secrets?.length || !!view.status.missing_variables?.length
}

/** Whether a server matches the Tools search: its name, its address or command, or the agent it was found in. */
export function serverMatches(server: McpGatewayServer, query: string, source = ''): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [server.name, transportSummary(server), source].some((field) => field.toLowerCase().includes(needle))
}

/** The Tools page under a search. An empty query keeps everything; `hiddenAttention` counts saved servers
 *  the filter hides that need the person, so a filtered page never reads as all clear. */
export function filterTools(servers: readonly McpGatewayServerView[], found: readonly McpGatewayFoundServer[], query: string): { servers: McpGatewayServerView[]; found: McpGatewayFoundServer[]; hiddenAttention: number } {
  const kept = servers.filter((entry) => serverMatches(entry.server, query))
  return {
    servers: kept,
    found: found.filter((entry) => serverMatches(entry.server, query, PROVIDER_DISPLAY_NAME[entry.harness] ?? entry.harness)),
    hiddenAttention: servers.filter((entry) => needsAttention(entry) && !kept.includes(entry)).length,
  }
}

/** How the server's processes run, for the row's second line. Only a command can run once per thread. */
export function processSummary(view: McpGatewayServerView): string | null {
  if (view.server.transport.kind !== 'stdio') return null
  const chosen = view.server.process ?? 'auto'
  const mode = view.per_thread ? 'One process per thread' : 'One shared process'
  return chosen === 'auto' ? `${mode} (automatic)` : mode
}

/** Who may use it, in words. */
export function scopeSummary(server: McpGatewayServer, projectName: (id: ProjectId) => string | undefined): string {
  const scope = server.scope ?? {}
  const parts: string[] = []
  if (scope.projects) parts.push(scope.projects.length ? scope.projects.map((id) => projectName(id) ?? 'a removed project').join(', ') : 'no projects')
  if (scope.threads) parts.push(`${scope.threads.length} ${scope.threads.length === 1 ? 'thread' : 'threads'}`)
  if (scope.harnesses) parts.push(scope.harnesses.map((kind) => PROVIDER_DISPLAY_NAME[kind] ?? kind).join(', ') || 'no agents')
  return parts.length ? `Only ${parts.join(' · ')}` : 'Every project and agent'
}

export interface ValueRow { key: string; value: string; secret: boolean; /** A secret already saved: an empty value keeps it. */ saved: boolean }

export interface ServerForm {
  name: string
  enabled: boolean
  kind: 'stdio' | 'http'
  command: string
  /** One argument per line. */
  args: string
  cwd: string
  url: string
  /** Environment values for a command, headers for an address. */
  values: ValueRow[]
  /** `null` is every project. */
  projects: ProjectId[] | null
  /** `null` is every agent. */
  harnesses: ProviderKind[] | null
  /** Kept as they were: the page has no thread picker. */
  threads: string[] | null
  /** One process for every thread, or one per thread; `auto` decides by whether the server drives a browser. */
  process: McpGatewayProcess
  /** Keep a local server running while no thread uses it, instead of stopping it after a quiet period. */
  keepRunning: boolean
}

export const emptyForm = (): ServerForm => ({ name: '', enabled: true, kind: 'stdio', command: '', args: '', cwd: '', url: '', values: [], projects: null, harnesses: null, threads: null, process: 'auto', keepRunning: false })

export function formFromServer(server: McpGatewayServer): ServerForm {
  const transport = server.transport
  const values = transport.kind === 'stdio' ? transport.env ?? {} : transport.headers ?? {}
  return {
    name: server.name,
    enabled: server.enabled !== false,
    kind: transport.kind,
    command: transport.kind === 'stdio' ? transport.command : '',
    args: transport.kind === 'stdio' ? (transport.args ?? []).join('\n') : '',
    cwd: transport.kind === 'stdio' ? transport.cwd ?? '' : '',
    url: transport.kind === 'http' ? transport.url : '',
    values: Object.entries(values).map(([key, value]) => ({ key, value: value.secret ? '' : value.value ?? '', secret: !!value.secret, saved: !!value.secret })),
    projects: server.scope?.projects ?? null,
    harnesses: server.scope?.harnesses ?? null,
    threads: server.scope?.threads ?? null,
    process: server.process ?? 'auto',
    keepRunning: server.keep_running === true,
  }
}

const NAME = /^[a-z][a-z0-9_-]*$/

/** The daemon checks again; this catches what can be said before saving. */
export function nameProblem(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return 'Give the server a name.'
  if (trimmed.length > 48) return 'Use at most 48 characters.'
  if (!NAME.test(trimmed)) return 'Start with a lowercase letter, then use lowercase letters, digits, - or _.'
  if (trimmed.startsWith('koko')) return 'Names starting with “koko” are Koko’s own.'
  if (trimmed.includes('__') || trimmed.endsWith('_')) return 'Don’t use __ or end the name with _.'
  return null
}

/** The server to save, or the first thing to fix. */
export function serverFromForm(form: ServerForm): { server: McpGatewayServer } | { problem: string } {
  const named = nameProblem(form.name)
  if (named) return { problem: named }
  const values: Record<string, McpGatewayValue> = {}
  for (const row of form.values) {
    const key = row.key.trim()
    if (!key && !row.value) continue
    if (!key) return { problem: form.kind === 'stdio' ? 'Name every environment variable.' : 'Name every header.' }
    if (key in values) return { problem: `${key} is listed twice.` }
    if (row.secret) {
      if (!row.value && !row.saved) return { problem: `Enter the secret value for ${key}.` }
      values[key] = row.value ? { value: row.value, secret: true } : { secret: true }
    } else values[key] = { value: row.value }
  }
  const scope = {
    ...(form.projects ? { projects: form.projects } : {}),
    ...(form.harnesses ? { harnesses: form.harnesses } : {}),
    ...(form.threads ? { threads: form.threads } : {}),
  }
  if (form.kind === 'stdio') {
    const command = form.command.trim()
    if (!command) return { problem: 'Enter the command that starts the server.' }
    const cwd = form.cwd.trim()
    const args = form.args.split('\n').map((line) => line.trim()).filter(Boolean)
    return { server: { name: form.name.trim(), enabled: form.enabled, transport: { kind: 'stdio', command, ...(args.length ? { args } : {}), ...(cwd ? { cwd } : {}), ...(Object.keys(values).length ? { env: values } : {}) }, scope, ...(form.process !== 'auto' ? { process: form.process } : {}), ...(form.keepRunning ? { keep_running: true } : {}) } }
  }
  const url = form.url.trim()
  if (!url) return { problem: 'Enter the server’s address.' }
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url)) return { problem: 'Use an https:// address. Plain http:// is only for a server on this computer.' }
  return { server: { name: form.name.trim(), enabled: form.enabled, transport: { kind: 'http', url, ...(Object.keys(values).length ? { headers: values } : {}) }, scope } }
}

/** A recent call, in one line. */
export function operationLine(operation: McpGatewayOperation): { line: string; tone: Tone } {
  const what = operation.tool
  switch (operation.state) {
    case 'completed': return { line: `${what} finished`, tone: 'normal' }
    case 'running': return { line: `${what} is running`, tone: 'normal' }
    case 'interrupted': return { line: `${what} was cut off when Koko stopped, and was not sent again`, tone: 'warning' }
    default: return { line: `${what} failed${operation.problem ? `: ${operation.problem}` : ''}`, tone: 'danger' }
  }
}

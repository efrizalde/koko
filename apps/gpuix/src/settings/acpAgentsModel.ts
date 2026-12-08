// The words the ACP agents section shows, from what the daemon reports.
import type { AcpAgentSummary, AcpAuthEnvVar, AcpRegistryAgent } from '../../../../packages/koko-client/src/types.ts'

const list = (items: readonly string[]) => new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(items)

/** "Installed from the ACP registry", "Runs your own copy", "A local command". */
export function installLine(agent: AcpAgentSummary): string {
  switch (agent.agent.source) {
    case 'registry': return agent.agent.version ? `Installed from the ACP registry at ${agent.agent.version}` : 'Installed from the ACP registry'
    case 'override': return 'Runs your own copy with the registry’s arguments'
    default: return 'A local command'
  }
}

/** Who publishes a registry agent, by name only ("GitHub", "Moonshot AI"): the authors without their e-mail addresses. */
export function publisherName(agent: AcpRegistryAgent): string | null {
  const names = (agent.authors ?? []).map((author) => author.replace(/<[^>]*>/g, '').trim()).filter((name) => name && !name.includes('@'))
  return names.length ? list(names) : null
}

/** A registry description short enough for two lines of a card: cut at a word and closed with an ellipsis. */
export function shortDescription(text: string, max = 64): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const cut = clean.slice(0, max)
  return `${cut.slice(0, cut.lastIndexOf(' ') > max * 0.6 ? cut.lastIndexOf(' ') : max).replace(/[\s,.;:–—-]+$/, '')}…`
}

/** The install sheet's chips: the version, the license, and how it arrives ("npm", "uv", "Download", "Your copy"). */
export function installFacts(agent: AcpRegistryAgent, program?: string): string[] {
  const how = program ? 'Your copy' : agent.install === 'npm' ? 'npm' : agent.install === 'uv' ? 'uv' : 'Download'
  const license = agent.license ? agent.license.charAt(0).toUpperCase() + agent.license.slice(1) : 'No license listed'
  return [`v${agent.version}`, license, how]
}

/** What the install sheet says Koko does, one fact per line, for behind its disclosure. `info` is a limit, not a safeguard. */
export function installSteps(agent: AcpRegistryAgent, program?: string): { kind: 'safe' | 'info'; text: string }[] {
  const publisher = publisherName(agent)
  const steps: { kind: 'safe' | 'info'; text: string }[] = program
    ? [{ kind: 'safe', text: `Runs your copy at ${program}` }]
    : agent.install === 'npm'
      ? [{ kind: 'safe', text: publisher ? `Checks it’s the package ${publisher} published` : 'Checks it’s the published package' }, { kind: 'safe', text: 'Its install scripts don’t run' }]
      : agent.install === 'uv'
        ? [{ kind: 'safe', text: 'Installs the exact version with uv' }]
        : [{ kind: 'safe', text: 'Checks the download before it runs' }]
  steps.push({ kind: 'safe', text: 'Updates only when you choose' })
  steps.push({ kind: 'info', text: 'Rewind and subagents don’t work with it yet' })
  return steps
}

/**
 * What an ACP agent can and can't do in Koko, from what it negotiated: the protocol and what it can (`ACP v2 · Reopens conversations · Reads images`)
 * and the line of what no ACP agent can do here yet. A rollback starts a fresh session instead of rewinding it.
 */
export function agentFacts(agent: AcpAgentSummary): { can: string[]; cannot: string } {
  const caps = agent.capabilities
  const can: string[] = []
  if (caps) can.push(`ACP v${caps.protocol_version}`)
  if (caps?.load_session) can.push('Reopens conversations')
  if (caps?.images) can.push('Reads images')
  if (agent.permission_modes.includes('auto')) can.push('Has its own Auto mode')
  // Koko imports an agent's sessions when it lists them and can reopen them (`session/list` and `session/load`).
  const imports = !!caps?.list_sessions && !!caps.load_session
  return { can, cannot: imports ? 'No fork, rewind, subagents or usage meter' : 'No fork, rewind, subagents, usage meter or session import' }
}

/** One argument per non-empty line, without the spaces around it: no shell splitting, quoting or expansion. */
export const splitArguments = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter(Boolean)

/**
 * Where an added agent stands, in a few words, and the one fix its row offers: `update` (a newer registry version),
 * `add_key` (it reads a key and none is saved, with no other way to sign in), `sign_in`, `reinstall` (Koko's copy is gone),
 * `edit_command` (your program is gone), `check_again` (it failed to start for another reason), or none.
 */
export type AgentFix = 'update' | 'add_key' | 'sign_in' | 'reinstall' | 'edit_command' | 'check_again'
export interface AgentStatus { line: string; tone: 'normal' | 'warning' | 'danger'; fix: AgentFix | null; key?: AcpAuthEnvVar; /** An update: the installed and the newer version, shown as "1.60.0 → 1.61.1". */ update?: { from: string; to: string } }

/** The key an agent needs before it can start: it asks for one, none is saved, and it offers no other sign-in. */
export function neededKey(agent: AcpAgentSummary): AcpAuthEnvVar | undefined {
  const methods = agent.capabilities?.auth_methods ?? []
  const keys = methods.filter((method) => method.kind === 'env_var').flatMap((method) => method.env ?? [])
  if (!keys.length || methods.some((method) => method.kind !== 'env_var')) return undefined
  if (keys.some((key) => key.set) || Object.keys(agent.agent.env ?? {}).some((name) => keys.some((key) => key.name === name))) return undefined
  return keys.find((key) => !key.optional) ?? keys[0]
}

export function agentStatus(agent: AcpAgentSummary): AgentStatus {
  const version = agent.agent.version ?? agent.capabilities?.agent_version ?? null
  const problem = agent.problem
  if (problem?.kind === 'tool_missing') {
    return agent.agent.source === 'registry'
      ? { line: 'Its program is missing. Install it again.', tone: 'danger', fix: 'reinstall' }
      : { line: 'Can’t find its program', tone: 'danger', fix: 'edit_command' }
  }
  const key = neededKey(agent)
  if (key) return { line: 'Needs an API key', tone: 'warning', fix: 'add_key', key }
  if (problem?.kind === 'signed_out') return { line: 'Needs you to sign in', tone: 'warning', fix: agent.capabilities?.auth_methods?.some((m) => m.kind === 'terminal') ? 'sign_in' : 'add_key' }
  if (problem) return { line: problem.title ?? 'Didn’t start', tone: 'danger', fix: 'check_again' }
  if (agent.latest_version) return { line: `Version ${version ?? 'unknown'} · ${agent.latest_version} is available`, tone: 'normal', fix: 'update', update: { from: version ?? 'Installed', to: agent.latest_version } }
  switch (agent.agent.source) {
    case 'registry': return { line: version ? `Version ${version}` : 'Ready', tone: 'normal', fix: null }
    case 'override': return { line: version ? `Your installed copy · version ${version}` : 'Your installed copy', tone: 'normal', fix: null }
    default: return { line: 'Your own command', tone: 'normal', fix: null }
  }
}

/**
 * Agents people look for first, in this order; the rest follow by name. Claude and Codex are left out: Koko runs them
 * natively (Installed agents, above), and their registry wrappers are easy to mistake for them.
 */
export const POPULAR_AGENTS = ['gemini', 'github-copilot-cli', 'goose', 'qwen-code', 'cline', 'opencode', 'mistral-vibe', 'kimi-code', 'amp-acp', 'auggie', 'factory-droid', 'junie']

/** The registry in the order the list shows it: popular agents first, then by name; a search matches name, id, description and authors. */
export function registryOrder(agents: readonly AcpRegistryAgent[], query = ''): AcpRegistryAgent[] {
  const lower = query.trim().toLowerCase()
  const rank = (agent: AcpRegistryAgent) => { const at = POPULAR_AGENTS.indexOf(agent.id); return at < 0 ? POPULAR_AGENTS.length : at }
  return agents
    .filter((agent) => !lower || `${agent.name} ${agent.id} ${agent.description ?? ''} ${(agent.authors ?? []).join(' ')}`.toLowerCase().includes(lower))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

import type { ProviderCommand, ProviderKind, SkillInfo } from './types.ts';

export const LOCAL_COMMAND_NAMES = ['resume', 'sessions', 'clear', 'new', 'btw', 'fork', 'stop', 'activity', 'agents', 'reconnect', 'attach', 'changes', 'terminal', 'files', 'environment', 'pr', 'archive', 'settings', 'usage'];
const controls = new Set(['model', 'effort', 'fast', 'switch', 'new', 'resume', 'clear', 'approvals']);
const ompTerminal = new Set(['stats', 'trace', 'browser', 'ssh', 'marketplace', 'share', 'computer', 'move', 'wt', 'fullscreen']);

const shortNames: Partial<Record<ProviderKind, string>> = { 'claude-code': 'claude', antigravity: 'agy', 'grok-build': 'grok' };
const shortName = (provider: ProviderKind) => shortNames[provider] ?? provider;
const commandLabel = (name: string) => {
  const words = name.replace(/[-_]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Where an ACP agent's `$name` command is filed as a skill. The driver sends it back as `$name` (`acp/content.rs`). */
export const AGENT_SKILL_PREFIX = 'acp://skill/';
/** An ACP agent's `$name` command, which belongs in the skills menu rather than under `/` (as in T3 Code). */
const isAgentSkill = (command: ProviderCommand, provider?: ProviderKind) => provider === 'acp' && command.name.startsWith('$');

/** An ACP agent's `$` commands as skills of its own: `$review` is the skill `review`, picked like any other. */
export function agentCommandSkills(commands: readonly ProviderCommand[], provider?: ProviderKind): SkillInfo[] {
  const seen = new Set<string>();
  return commands.flatMap((command) => {
    const name = command.name.slice(1).trim();
    if (!isAgentSkill(command, provider) || !name || seen.has(name.toLowerCase())) return [];
    seen.add(name.toLowerCase());
    return [{ name, description: command.description || null, path: `${AGENT_SKILL_PREFIX}${encodeURIComponent(name)}`, scope: 'other', enabled: true }];
  });
}

export function nativeCommandSpecs(commands: readonly ProviderCommand[], provider?: ProviderKind) {
  return commands.filter(c => c.source !== 'skill' && !controls.has(c.name) && !isAgentSkill(c, provider)
    && !(provider === 'omp' && ompTerminal.has(c.name))
    && !(provider === 'antigravity' && ['browser', 'schedule'].includes(c.name))
    && (c.name !== 'compact' || (provider === 'omp' && !!c.subcommands?.length)))
    .map(c => ({ ...c, invocation: c.name, label: commandLabel(c.name),
      name: c.name === 'compact' || LOCAL_COMMAND_NAMES.includes(c.name) ? `${shortName(provider ?? 'codex')}:${c.name}` : c.name }));
}

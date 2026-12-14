// A sent message's skill chip (#392): which skill definition it opens. The part a message carries names the skill and
// the path it had when sent; the file that opens is resolved again through the thread's project skill index
// (`skills.list` on the thread's machine), so a skill that moved opens where it lives now and one that is gone reads
// as inert with the reason in its tooltip. UI-free: `InlineTokens.tsx` draws the chip and owns the hooks.
import type { SkillInfo } from '../../../../packages/koko-client/src/types.ts'

/** The skill a sent chip names: a `$skill` (or a skill-backed `/command`, sent as the same part), or a plugin `@mention`. */
export interface SkillChipTarget {
  name: string
  /** The definition path the part carried when sent; disambiguates same-named skills, never opened as written. */
  path: string
  /** A plugin mention chip: only a plugin-scoped index row is its definition. */
  plugin?: boolean
}

export type SkillChipState =
  | { kind: 'checking' }
  | { kind: 'found'; skill: SkillInfo }
  | { kind: 'missing' }
  | { kind: 'unavailable' }
  | { kind: 'agent' }

/** At most this many characters of a skill's name in the bubble; the tooltip and accessible name carry it whole. */
export const SKILL_CHIP_LABEL_LIMIT = 32

export function skillChipLabel(name: string): string {
  const chars = [...name]
  return chars.length <= SKILL_CHIP_LABEL_LIMIT ? name : `${chars.slice(0, SKILL_CHIP_LABEL_LIMIT - 1).join('')}…`
}

/** A skill the agent itself provides (`acp://skill/…`, `koko://…`): there is no definition file on the machine. */
export const isAgentProvidedSkill = (path: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(path)

const normalizedPath = (path: string): string => {
  const slashed = path.replace(/\\/g, '/')
  // Windows paths compare without case; POSIX paths keep it.
  return /^[a-z]:\//i.test(slashed) ? slashed.toLowerCase() : slashed
}

const SCOPE_RANK: Record<string, number> = { project: 0, repo: 1, user: 2, app: 3, plugin: 3, system: 4, admin: 4, other: 5 }

/**
 * The index row a chip opens, or null when the project no longer lists it. The sent path wins when a row still sits
 * there (same-named skills in different scopes stay apart); otherwise the name resolves, preferring an enabled row
 * from the agent's own folders and the nearest scope. A disabled row still opens: auditing what ran is the point.
 */
export function resolveSkillChip(skills: readonly SkillInfo[], target: SkillChipTarget): SkillInfo | null {
  const rows = skills.filter((skill) => skill.path && !isAgentProvidedSkill(skill.path) && (skill.scope === 'plugin') === !!target.plugin)
  const sent = normalizedPath(target.path)
  const exact = rows.find((skill) => normalizedPath(skill.path) === sent)
  if (exact) return exact
  const name = target.name.trim().toLowerCase()
  const named = rows.filter((skill) => skill.name.trim().toLowerCase() === name)
  if (!named.length) return null
  const rank = (skill: SkillInfo) => (skill.enabled ? 0 : 8) + (skill.home ? 4 : 0) + (SCOPE_RANK[skill.scope] ?? 5)
  return named.reduce((best, skill) => (rank(skill) < rank(best) ? skill : best))
}

/** The chip's tooltip, which is also its accessible name: it always names the skill, whole and uncapped. */
export function skillChipTip(name: string, state: SkillChipState): string {
  switch (state.kind) {
    case 'found': return `Open the ${name} skill file`
    case 'missing': return `The ${name} skill isn't in this project anymore, so there's no file to open`
    case 'unavailable': return `Couldn't check the ${name} skill file on this thread's machine`
    case 'agent': return `${name} is provided by the agent, so there's no skill file to open`
    case 'checking': return `Skill ${name}`
  }
}

/**
 * One `skills.list` read shared by every chip of a project: bubbles mount and unmount as the transcript scrolls, and
 * the index only has to be as fresh as the client's own cache. A failed read is forgotten, so the next chip retries.
 */
const INDEX_TTL_MS = 60_000
const INDEX_LIMIT = 24
const indexes = new Map<string, { at: number; read: Promise<SkillInfo[]> }>()

export function skillIndex(key: string, load: () => Promise<SkillInfo[]>, now = Date.now()): Promise<SkillInfo[]> {
  const kept = indexes.get(key)
  if (kept && now - kept.at < INDEX_TTL_MS) return kept.read
  const read = load()
  indexes.delete(key)
  indexes.set(key, { at: now, read })
  while (indexes.size > INDEX_LIMIT) indexes.delete(indexes.keys().next().value!)
  void read.catch(() => { if (indexes.get(key)?.read === read) indexes.delete(key) })
  return read
}

export interface SkillFileOpener {
  /** The workspace-relative path the daemon places `path` at, or null when it cannot. */
  resolveWorkspace: (path: string) => Promise<string | null>
  /** Outside the workspace: the allowed path, `'cancelled'` when the user said no, null when it cannot open. */
  allowOutside: (path: string) => Promise<string | 'cancelled' | null>
  openTab: (path: string) => void
}

/**
 * Open a resolved skill definition the way a chat file link opens: a project skill as its workspace tab, a skill
 * outside the workspace read-only once the daemon (and, on its own machine, the user) allows it. A file that vanished
 * since the index was read says so instead of opening a tab that cannot load.
 */
export async function openSkillFile(opener: SkillFileOpener, skill: Pick<SkillInfo, 'name' | 'path'>): Promise<'opened' | 'cancelled'> {
  const workspace = await opener.resolveWorkspace(skill.path)
  if (workspace) { opener.openTab(workspace); return 'opened' }
  const outside = await opener.allowOutside(skill.path)
  if (outside === 'cancelled') return 'cancelled'
  if (!outside) throw new Error(`The ${skill.name} skill file is no longer available on this thread's machine.`)
  opener.openTab(outside)
  return 'opened'
}

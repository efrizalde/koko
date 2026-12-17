// The words and rows of a skill's page (`SkillPage.tsx`), UI-free so they are tested without a window. The page lifts a
// SKILL.md's name and description into its header and shows the rest of the front matter as details beside the files.
import { splitFrontMatter, type FmEntry } from '../dock/frontMatter.ts'
import { skillSourceLabel } from '../../../../packages/koko-client/src/skillSources.ts'
import { SKILL_HOME_DETAILS } from '../../../../packages/koko-client/src/skillSync.ts'
import { formatBytes } from '../../../../packages/koko-client/src/textPreview.ts'
import { codes, type SkillFileEntry, type SkillInfo } from '../../../../packages/koko-client/src/types.ts'

export interface SkillDetail { label: string; value: string }

/** Front matter keys the header already shows. */
const HEADER_KEYS = new Set(['name', 'description'])

/** "allowed-tools" reads "Allowed tools". */
export function detailLabel(key: string): string {
  const words = key.replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim().toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function entryValue(entry: FmEntry): string {
  if (entry.kind === 'scalar') return entry.scalar?.value.trim() ?? ''
  if (entry.kind === 'list') return (entry.items ?? []).map((item) => item.scalar.value.trim()).filter(Boolean).join(', ')
  return (entry.display ?? '').replace(/\s+/g, ' ').trim()
}

/** A SKILL.md for its page: the body without front matter, and every front matter key but the header's as a detail. */
export function skillDocument(content: string): { body: string; details: SkillDetail[] } {
  const doc = splitFrontMatter(content)
  if (!doc) return { body: content, details: [] }
  const details = doc.entries
    .filter((entry) => !HEADER_KEYS.has(entry.key.toLowerCase()))
    .map((entry) => ({ label: detailLabel(entry.key), value: entryValue(entry) }))
    .filter((detail) => detail.value)
  return { body: doc.body.replace(/^(?:[ \t]*\r?\n)+/, ''), details }
}

/** Where the skill comes from: "Personal · ~/.claude/skills", "Project", "Plugin". */
export function skillSource(skill: Pick<SkillInfo, 'scope' | 'plugin' | 'home'>): string {
  const label = skillSourceLabel(skill)
  return skill.home ? `${label} · ${SKILL_HOME_DETAILS[skill.home].path}` : label
}

export interface SkillFileRow {
  path: string
  /** The file's own name. */
  name: string
  /** The folders above it inside the skill ("references/"), empty at the top. */
  folder: string
  size: string
}

/** The rail's file rows, in the daemon's order (`SKILL.md` first). */
export function fileRows(files: readonly SkillFileEntry[]): SkillFileRow[] {
  return files.map((file) => {
    const cut = file.path.lastIndexOf('/')
    return { path: file.path, name: file.path.slice(cut + 1), folder: cut >= 0 ? file.path.slice(0, cut + 1) : '', size: formatBytes(file.size) }
  })
}

export const isMarkdownFile = (path: string) => /\.(?:md|markdown|mdx)$/i.test(path)

/** Why a page could not open: an older daemon without `skills.read`, a path that is not (or no longer) a skill, or anything else. */
export function skillPageProblem(error: unknown): 'update' | 'missing' | 'other' {
  const code = (error as { code?: unknown } | null)?.code
  if (code === codes.METHOD_NOT_FOUND) return 'update'
  if (code === codes.NOT_FOUND) return 'missing'
  return 'other'
}

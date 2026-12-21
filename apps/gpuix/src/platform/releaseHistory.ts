// The bundled release history: every version's notes, readable offline.
//
// The source of truth is the repository's `CHANGELOG.md` (one `###` section
// per release, newest first; a heading may carry its release date after a
// `·`). The packaged app is a compiled binary with no loose changelog beside
// it, so the parsed entries are committed as `releaseHistory.json` and
// bundled by the build. Regenerate after editing the changelog:
//
//   bun apps/gpuix/scripts/gen-release-history.ts
//
// `releaseHistory.test.ts` fails when the JSON and the changelog drift, so a
// release bump that forgets the regeneration cannot ship stale notes.
import bundled from './releaseHistory.json'
import { compareVersions } from '../shell/platform.ts'

export interface ReleaseLink { label: string; url: string }
export interface ReleaseEntry {
  version: string
  /** `Stable`, `Initial`, … as written in the changelog heading. */
  channel: string
  /** Release date (`YYYY-MM-DD`) when the heading carries one; older entries predate dated headings. */
  date: string | null
  /** The section's prose, paragraphs joined, Markdown links flattened to their labels. */
  summary: string
  links: ReleaseLink[]
}

/**
 * Changelog link labels are pull request titles. Strip the commit prefix
 * (`[daemon] fix(usage):`) so the in-app list reads as plain sentences.
 */
function cleanLabel(label: string): string {
  const plain = label
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/^(?:feat|fix|perf|refactor|chore|docs|test|build|ci|style|revert)(?:\([^)]*\))?!?:\s*/i, '')
    .trim()
  return plain ? plain[0]!.toUpperCase() + plain.slice(1) : label
}

const HEADING = /^###\s+(.+?)\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+alpha)?(?:\s+·\s+(\d{4}-\d{2}-\d{2}))?\s*$/

/** Parse `CHANGELOG.md` into release entries, newest first as written. */
export function parseReleaseHistory(markdown: string): ReleaseEntry[] {
  const entries: ReleaseEntry[] = []
  let current: { entry: ReleaseEntry; prose: string[] } | null = null
  const flush = () => {
    if (!current) return
    current.entry.summary = current.prose.join('\n\n')
    entries.push(current.entry)
    current = null
  }
  for (const line of markdown.split(/\r?\n/)) {
    const heading = HEADING.exec(line)
    if (heading) {
      flush()
      current = {
        entry: { version: heading[2]!, channel: heading[1]!, date: heading[3] ?? null, summary: '', links: [] },
        prose: [],
      }
      continue
    }
    if (!current) continue
    const item = /^-\s+\[(.+)\]\((https?:\/\/[^)]+)\)\s*$/.exec(line.trim())
    if (item) {
      current.entry.links.push({ label: cleanLabel(item[1]!), url: item[2]! })
      continue
    }
    const text = line.trim()
    if (text) current.prose.push(text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'))
  }
  flush()
  return entries
}

/** Every bundled release, newest first. */
export const RELEASE_HISTORY: ReleaseEntry[] = bundled as ReleaseEntry[]

/**
 * The notes to show for a running version: its own entry, or for a dev build
 * (`0.1.12-dev.3`, which has no entry of its own) the newest entry not newer
 * than it. Null when nothing bundled is old enough (a build older than the
 * first entry).
 */
export function releaseEntryFor(version: string, history: ReleaseEntry[] = RELEASE_HISTORY): ReleaseEntry | null {
  let best: ReleaseEntry | null = null
  for (const entry of history) {
    let order: number
    try { order = compareVersions(entry.version, version) } catch { continue }
    if (order > 0) continue
    if (!best || compareVersions(entry.version, best.version) > 0) best = entry
  }
  return best
}

/** `2026-12-12` → `Dec 12, 2026`, in UTC so the bundled date never shifts by timezone. */
export function formatReleaseDate(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return date
  return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

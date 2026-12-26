import { posix, win32 } from 'node:path'
import {
  isFreeChatProject,
  providerDisplayName,
  type Project,
  type ProviderKind,
  type SavedSession,
  type SessionsListResult,
  type SpaceId,
} from '../../../../packages/koko-client/src/types.ts'

export const SESSION_PROVIDERS = ['claude-code', 'codex', 'opencode', 'pi', 'omp', 'cursor', 'antigravity', 'muse', 'acp'] as const
export const SESSION_PAGE_SIZE = 100
const FETCHES_PER_LOAD = 4

type SessionProject = Pick<Project, 'id' | 'path' | 'name' | 'space_id'>

function projectPathKey(path: string): string | undefined {
  const windows = /^[a-z]:[\\/]|^\\|^\/\/[^/]+\/[^/]+/i.test(path)
  if (!windows && !path.startsWith('/')) return undefined
  return windows
    ? `w:${win32.normalize(path).replaceAll('\\', '/').replace(/\/$/, '').toLowerCase()}`
    : `p:${posix.normalize(path).replace(/\/$/, '')}`
}

export class SessionProjectIndex {
  readonly #projects = new Map<string, SessionProject>()

  constructor(projects: readonly SessionProject[]) {
    for (const project of projects) {
      const key = projectPathKey(project.path)
      if (key && !this.#projects.has(key)) this.#projects.set(key, project)
    }
  }

  owner(cwd: string): SessionProject | undefined {
    let key = projectPathKey(cwd)
    while (key !== undefined) {
      const owner = this.#projects.get(key)
      if (owner) return owner
      const slash = key.lastIndexOf('/')
      if (slash < 0) break
      key = key.slice(0, slash)
    }
  }

  row(session: SavedSession, spaceId: SpaceId | null): SessionRow | undefined {
    const owner = this.owner(session.cwd)
    if (spaceId !== null && owner && !isFreeChatProject(owner.id) && owner.space_id !== spaceId) return undefined
    const folder = owner?.name ?? (session.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || session.cwd)
    return { key: `${session.provider}:${session.id}`, session, folder }
  }
}

export type SessionRow = { key: string; session: SavedSession; folder: string }

export type SessionCollisionLabel = { agent?: string; label: string }

/**
 * Agent names for rows whose shown title collides within `rows` only, so a
 * search or filter that leaves one row drops the label with the collision.
 * Unique titles get no entry and render as before. An agent name that repeats
 * the title is left out of both the row text and the accessible label.
 */
export function collidingSessionLabels(rows: readonly SessionRow[]): Map<string, SessionCollisionLabel> {
  const titleOf = (row: SessionRow) => row.session.title.trim() || 'Untitled session'
  const counts = new Map<string, number>()
  for (const row of rows) {
    const key = titleOf(row).toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const labels = new Map<string, SessionCollisionLabel>()
  for (const row of rows) {
    const title = titleOf(row)
    if ((counts.get(title.toLowerCase()) ?? 0) < 2) continue
    const name = providerDisplayName(row.session.provider)
    const agent = name.toLowerCase() === title.toLowerCase() ? undefined : name
    const label = [title, agent, row.folder, row.session.thread_id ? 'In Koko' : undefined]
      .filter(Boolean)
      .join(', ')
    labels.set(row.key, { agent, label })
  }
  return labels
}

export function selectedSessionIndex(rows: readonly SessionRow[], key: string | undefined): number {
  if (!rows.length) return -1
  return key === undefined ? 0 : Math.max(0, rows.findIndex((row) => row.key === key))
}

type FetchResult = SessionsListResult | null
type Waiting = { run: () => Promise<void>; supersede: () => void }

export class LatestSessionRequests {
  readonly #running = new Map<ProviderKind, Waiting | null>()

  request(kind: ProviderKind, current: () => boolean, fetch: () => Promise<SessionsListResult>): Promise<FetchResult> {
    if (!current()) return Promise.resolve(null)
    const { promise, resolve, reject } = Promise.withResolvers<FetchResult>()
    const run = async () => {
      this.#running.set(kind, null)
      try {
        const result = current() ? await fetch() : null
        resolve(current() ? result : null)
      } catch (error) {
        if (current()) reject(error)
        else resolve(null)
      } finally {
        const waiting = this.#running.get(kind)
        if (waiting) void waiting.run()
        else this.#running.delete(kind)
      }
    }
    if (this.#running.has(kind)) {
      this.#running.get(kind)?.supersede()
      this.#running.set(kind, { run, supersede: () => resolve(null) })
    } else void run()
    return promise
  }
}

type RankedRow = { row: SessionRow; time: number; submillis: number }

type Stream = {
  kind: ProviderKind
  cursor: string | null
  done: boolean
  rows: RankedRow[]
  offset: number
  cursors: Set<string>
}

const compareRows = (a: RankedRow, b: RankedRow) =>
  b.time - a.time || b.submillis - a.submillis || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0)

export class SessionPager {
  readonly #streams: Stream[]
  readonly #pages: SessionRow[][] = []
  readonly #seen = new Set<string>()
  readonly #errors = new Map<ProviderKind, unknown>()
  #loading = false

  constructor(kinds: readonly ProviderKind[], readonly toRow: (session: SavedSession) => SessionRow | undefined) {
    this.#streams = kinds.map((kind) => ({ kind, cursor: null, done: false, rows: [], offset: 0, cursors: new Set() }))
  }

  get hasMore(): boolean {
    return this.#streams.some((stream) => stream.offset < stream.rows.length || !stream.done)
  }

  get errors(): ReadonlyMap<ProviderKind, unknown> { return this.#errors }
  get lastPage(): number { return Math.max(0, this.#pages.length - 1) }
  page(index: number): readonly SessionRow[] | undefined { return this.#pages[index] }

  async load(fetch: (kind: ProviderKind, cursor: string | null) => Promise<FetchResult>, current: () => boolean): Promise<void> {
    if (this.#loading || !current()) return
    this.#loading = true
    const additions: SessionRow[] = []
    const tail = this.#pages.at(-1)
    const room = tail && tail.length < SESSION_PAGE_SIZE ? SESSION_PAGE_SIZE - tail.length : SESSION_PAGE_SIZE
    let rounds = 0
    try {
      while (additions.length < room && current()) {
        // An unfetched head might outrank every buffered row. Only advance after it is known or the provider failed.
        const refill = this.#streams.filter((stream) => !stream.done && stream.offset === stream.rows.length)
        if (refill.length) {
          if (rounds++ === FETCHES_PER_LOAD) break
          await Promise.all(refill.map((stream) => this.#refill(stream, fetch, current)))
          if (!current()) return
          continue
        }
        let best: Stream | undefined
        for (const stream of this.#streams) {
          const row = stream.rows[stream.offset]
          if (row && (!best || compareRows(row, best.rows[best.offset]!) < 0)) best = stream
        }
        if (!best) break
        const { row } = best.rows[best.offset++]!
        if (this.#seen.has(row.key)) continue
        this.#seen.add(row.key)
        additions.push(row)
      }
      if (!current() || !additions.length) return
      if (tail && tail.length < SESSION_PAGE_SIZE) this.#pages[this.#pages.length - 1] = tail.concat(additions)
      else this.#pages.push(additions)
    } finally {
      this.#loading = false
    }
  }

  async #refill(stream: Stream, fetch: (kind: ProviderKind, cursor: string | null) => Promise<FetchResult>, current: () => boolean) {
    try {
      const result = await fetch(stream.kind, stream.cursor)
      if (!current()) return
      if (!result) { stream.done = true; return }
      stream.rows = []
      stream.offset = 0
      for (const session of result.sessions) {
        const row = this.toRow(session)
        if (row) stream.rows.push({
          row,
          time: Date.parse(session.updated_at) || 0,
          submillis: Number(`0.${/\.\d{3}(\d+)/.exec(session.updated_at)?.[1] ?? ''}`),
        })
      }
      stream.rows.sort(compareRows)
      const next = result.next_cursor
      if (next !== null && stream.cursors.has(next)) throw new Error('The agent repeated a session page. Refresh to try again.')
      if (next !== null) stream.cursors.add(next)
      stream.cursor = next
      stream.done = next === null
    } catch (error) {
      if (!current()) return
      stream.done = true
      this.#errors.set(stream.kind, error)
    }
  }
}

// ⌘⇧C: copy the active surface's canonical reference (#332) — the browser
// page's URL, a pull request or issue URL, a file or folder path, a diff path
// or commit SHA, a thread link. This module is the pure half: what each
// surface kind contributes and how a copied value is made safe. Surfaces
// whose state is component-local (the diff source, the Explorer's focused
// row, the pulls page's selection, a terminal's selection) publish their
// current reference here; `copySurfaceAction.ts` reads the stores and does
// the copying.
import type { Tab } from '../tabs/model.ts'
import { githubRepo } from '../pulls/tabTargets.ts'

export type ReferenceKind =
  | 'page-url'
  | 'pull-request-url'
  | 'issue-url'
  | 'file-path'
  | 'folder-path'
  | 'diff-path'
  | 'commit'
  | 'thread-link'
  | 'selection'

export interface SurfaceReference {
  kind: ReferenceKind
  /** The exact text for the clipboard. URLs arrive credential-stripped. */
  text: string
}

/** What the confirmation calls each kind ("Copied pull request URL"). Never the value itself. */
export const REFERENCE_LABEL: Record<ReferenceKind, string> = {
  'page-url': 'page URL',
  'pull-request-url': 'pull request URL',
  'issue-url': 'issue URL',
  'file-path': 'file path',
  'folder-path': 'folder path',
  'diff-path': 'diff path',
  commit: 'commit SHA',
  'thread-link': 'thread link',
  selection: 'selection',
}

// ---- making a copied URL safe -------------------------------------------------------------------------------

const SECRET_PARAMS = new Set([
  'token', 'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey', 'api-key',
  'password', 'passwd', 'secret', 'auth', 'authorization', 'session', 'sessionid',
  'session_id', 'signature', 'sig', 'credential', 'credentials', 'private_token',
])

/**
 * A URL with its embedded credentials removed: the userinfo (`user:pass@`)
 * and secret-bearing query parameters. Anything that is not an http(s)/ws(s)
 * URL (a file path, a search phrase) comes back unchanged, except a
 * scheme-relative userinfo the URL parser rejected, which is stripped by
 * pattern so a malformed credential-bearing URL still cannot leak.
 */
export function stripUrlCredentials(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1')
  }
  if (!/^(https?|wss?):$/.test(url.protocol)) return value
  url.username = ''
  url.password = ''
  for (const name of [...url.searchParams.keys()]) {
    if (SECRET_PARAMS.has(name.toLowerCase())) url.searchParams.delete(name)
  }
  return url.toString()
}

// ---- canonical references ------------------------------------------------------------------------------------

/** A thread's link: `koko://thread/<id>`, with the owning machine named when it is not this one. */
export function threadReference(threadId: string, machineId?: string | null, localMachineId?: string | null): SurfaceReference {
  const machine = machineId && machineId !== localMachineId ? `${machineId}/` : ''
  return { kind: 'thread-link', text: `koko://thread/${machine}${threadId}` }
}

/** A pull request's URL from a repository remote (`github.com/acme/app`, `git@…`, a GitLab host). Null when the remote names no known forge. */
export function pullRequestUrl(remote: string | null | undefined, number: number): string | null {
  const github = githubRepo(remote)
  if (github) return `https://github.com/${github}/pull/${number}`
  const gitlab = gitlabRepo(remote)
  if (gitlab) return `https://${gitlab.host}/${gitlab.path}/-/merge_requests/${number}`
  return null
}

/** An issue's URL from a repository remote. Null when the remote names no known forge. */
export function issueUrl(remote: string | null | undefined, number: number): string | null {
  const github = githubRepo(remote)
  if (github) return `https://github.com/${github}/issues/${number}`
  const gitlab = gitlabRepo(remote)
  if (gitlab) return `https://${gitlab.host}/${gitlab.path}/-/issues/${number}`
  return null
}

function gitlabRepo(value: string | null | undefined): { host: string; path: string } | null {
  if (!value) return null
  const clean = value.trim().replace(/\.git\/?$/, '').replace(/\/$/, '')
  const m = /^(?:(?:https?:\/\/|ssh:\/\/)(?:[^/@]+@)?|git@)?(gitlab\.[^/:]+|[^/:]*gitlab[^/:]*)[/:](.+)$/i.exec(clean)
  if (!m || !m[2]!.includes('/')) return null
  return { host: m[1]!.toLowerCase(), path: m[2]! }
}

/** A file tab's path made absolute against its root folder, with `:line` when the tab sits on one. */
export function fileReference(path: string, base: string | null | undefined, line?: number): SurfaceReference | null {
  const absolute = absolutePath(path, base)
  if (!absolute) return null
  return { kind: 'file-path', text: line && line > 0 ? `${absolute}:${line}` : absolute }
}

export function absolutePath(path: string, base: string | null | undefined): string | null {
  if (!path) return null
  if (/^\//.test(path) || /^[a-z]:[\\/]/i.test(path)) return path
  if (!base) return null
  const windows = /^[a-z]:[\\/]/i.test(base)
  const sep = windows ? '\\' : '/'
  const joined = `${base.replace(/[\\/]+$/, '')}${sep}${path.replace(/^\.\//, '')}`
  return windows ? joined.replace(/\//g, '\\') : joined
}

// ---- the published-reference registry --------------------------------------------------------------------------

const published = new Map<string, SurfaceReference>()

/** A mounted surface's current reference (null clears it). Keys: `diff:<threadId>:list|all`, `explorer:<threadId>`, `review:<threadId>`, `pulls`. */
export function publishSurfaceReference(key: string, reference: SurfaceReference | null) {
  if (reference) published.set(key, reference)
  else published.delete(key)
}

export const publishedReference = (key: string): SurfaceReference | null => published.get(key) ?? null

/** A terminal's selected text while it holds one (the native selection does not see terminal cells). */
let terminalSelection: string | null = null
export function publishTerminalSelection(text: string | null) {
  terminalSelection = text && text.length ? text : null
}
export const publishedTerminalSelection = (): string | null => terminalSelection

// ---- per-surface mapping ----------------------------------------------------------------------------------------

export interface TabContext {
  threadId: string
  /** The thread's folder (a file tab's `thread` root, a diff's paths). */
  cwd: string | null
  /** The project folder (a file tab's `project` root). */
  projectPath: string | null
  /** The machine that holds the thread, and this machine's id. */
  machineId?: string | null
  localMachineId?: string | null
  /** The browser tab's current address, already credential-stripped by the caller. */
  previewAddress: string | null
  /** A pull request tab's URL, resolved by the caller (a group member's remote needs a daemon read). */
  pullRequest: string | null
  /** The diff surface's published reference (a commit source's SHA), when the tab names no path. */
  diff: SurfaceReference | null
  /** The review surface's published reference (its linked pull request). */
  review: SurfaceReference | null
}

/** The canonical reference of one tab, or null when the tab kind has none (a terminal, a note, a picture…). */
export function tabReference(tab: Tab, ctx: TabContext): SurfaceReference | null {
  switch (tab.kind) {
    case 'chat':
      return threadReference(ctx.threadId, ctx.machineId, ctx.localMachineId)
    case 'thread':
      return threadReference(tab.id, ctx.machineId, ctx.localMachineId)
    case 'file':
      return fileReference(tab.path, tab.root === 'project' ? ctx.projectPath : ctx.cwd, tab.line)
    case 'diff': {
      if (tab.path) {
        const absolute = absolutePath(tab.path, ctx.cwd)
        return absolute ? { kind: 'diff-path', text: absolute } : null
      }
      return ctx.diff
    }
    case 'preview':
      return ctx.previewAddress ? { kind: 'page-url', text: ctx.previewAddress } : null
    case 'pr':
      return ctx.pullRequest ? { kind: 'pull-request-url', text: ctx.pullRequest } : null
    case 'review':
      return ctx.review
    case 'artifact': {
      if (tab.url) return { kind: 'page-url', text: stripUrlCredentials(tab.url) }
      const absolute = absolutePath(tab.path, ctx.cwd)
      return absolute ? { kind: 'file-path', text: absolute } : null
    }
    default:
      return null
  }
}

export type DockSurface = 'agents' | 'activity' | 'changes' | 'explorer' | 'project' | 'map' | 'notes' | 'tasks' | 'artifacts' | 'review' | 'terminal' | 'preview'

/** The dock panel's reference: the Explorer's focused row and the Changes panel's diff publish theirs; the rest have none. */
export function dockReference(tab: DockSurface | null, threadId: string): SurfaceReference | null {
  if (!tab) return null
  if (tab === 'explorer') return publishedReference(`explorer:${threadId}`)
  if (tab === 'changes') return publishedReference(`diff:${threadId}:list`)
  return null
}

// ---- the decision ------------------------------------------------------------------------------------------------

export interface CopyInputs {
  /** The native text selection (composer, editor, transcript), when there is one. */
  selection: string | null
  /** The focused terminal's selection, when a terminal holds focus. */
  terminalSelection: string | null
  /** The dock holds keyboard focus: its surface decides, with no fallback to the tab behind it. */
  dockFocused: boolean
  dock: SurfaceReference | null
  /** The pulls page is showing: its selection decides. */
  pullsPage: boolean
  pulls: SurfaceReference | null
  tab: SurfaceReference | null
}

/**
 * What ⌘⇧C copies: a text selection always wins; then the surface holding
 * focus (the dock when it has focus, the pulls page while it shows, else the
 * focused group's active tab). Null: nothing here has a reference.
 */
export function decideCopy(inputs: CopyInputs): SurfaceReference | null {
  if (inputs.terminalSelection) return { kind: 'selection', text: inputs.terminalSelection }
  if (inputs.selection && inputs.selection.trim()) return { kind: 'selection', text: inputs.selection }
  if (inputs.pullsPage) return inputs.pulls
  if (inputs.dockFocused) return inputs.dock
  return inputs.tab
}

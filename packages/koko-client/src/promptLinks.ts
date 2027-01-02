// Shareable prompt links (#45): `koko://prompt?text=...` opens a new-thread draft
// prefilled with the prompt. A link only prefills. It never sends, and it cannot
// change permission mode, branch, or worktree: those parameters are ignored.

export interface PromptLink {
  text: string
  repo?: string
  provider?: string
  model?: string
  pullRequest?: string
  /** Invisible characters removed from the carried prompt. */
  removedInvisible: number
}

export const PROMPT_LINK_MAX = 8000
// Zero-width, bidi-control, BOM, soft-hyphen, and tag characters hide inside pasted prompts.
// Tag characters (U+E0001, U+E0020 to U+E007F) can spell a whole hidden instruction.
const INVISIBLE = /[\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0001}\u{e0020}-\u{e007f}]/gu
// Cap by code units without splitting a surrogate pair: a lone half at the
// cut cannot be percent-encoded and would land in the draft as a broken glyph.
const cap = (text: string, max: number) => {
  if (text.length <= max) return text
  const high = text.charCodeAt(max - 1)
  const low = text.charCodeAt(max)
  return text.slice(0, high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? max - 1 : max)
}
const clean = (value: string | null, max: number) => {
  const text = cap((value ?? "").replace(INVISIBLE, "").trim(), max)
  return text || undefined
}

/** A prompt carried by a link: invisible characters stripped, length capped, removals counted. */
export function cleanLinkPrompt(raw: string): { text: string; removedInvisible: number } {
  return {
    text: cap(raw.replace(INVISIBLE, ""), PROMPT_LINK_MAX),
    removedInvisible: (raw.match(INVISIBLE) ?? []).length,
  }
}

function promptLinkFrom(get: (name: string) => string | null): PromptLink | null {
  const { text, removedInvisible } = cleanLinkPrompt(get("text") ?? "")
  if (!text.trim()) return null
  return {
    text,
    repo: clean(get("repo"), 256),
    provider: clean(get("provider"), 64),
    model: clean(get("model"), 128),
    pullRequest: clean(get("pr"), 256),
    removedInvisible,
  }
}

/** Parse a prompt link, or null when it is not one or names an unknown host. */
export function parsePromptLink(href: string): PromptLink | null {
  let value = href.trim()
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1)
  let url: URL
  try { url = new URL(value) } catch { return null }
  // The URL parser keeps the host's case for a non-special scheme, unlike https.
  if (url.protocol !== "koko:" || url.hostname.toLowerCase() !== "prompt" || (url.pathname && url.pathname !== "/")) return null
  return promptLinkFrom(name => url.searchParams.get(name))
}

/**
 * The same link after a router decoded its query string, as mobile deep
 * links arrive. Only the named fields are read, so a carried permission,
 * branch, worktree, or send flag is ignored exactly as in the raw link.
 */
export function promptLinkFromParams(
  params: Record<string, string | string[] | undefined>,
): PromptLink | null {
  return promptLinkFrom(name => {
    const value = params[name]
    return Array.isArray(value) ? value[0] ?? null : value ?? null
  })
}

/** Hosts whose web URLs name a repository in the first two path segments. */
const TWO_SEGMENT_HOSTS = new Set(["github.com", "bitbucket.org", "codeberg.org"])
const HOST_ALIASES: Record<string, string> = {
  "ssh.github.com": "github.com",
  "altssh.gitlab.com": "gitlab.com",
}

/**
 * The origin a prompt link names, as `host/owner/repo`, or undefined when
 * the value is a plain project name or path. Vendor web URLs resolve to
 * their repository: `https://github.com/owner/repo/pull/45` and the clone
 * forms `git@github.com:owner/repo.git` and `github.com/owner/repo` all
 * read as `github.com/owner/repo`, matching the normalized origin a
 * project carries. GitLab paths keep their subgroups and stop at the
 * `/-/` web marker. Any other host keeps its whole path, the same shape
 * the daemon stores for a clone URL, so a self-hosted origin still
 * matches. Userinfo, ports, queries, and fragments never survive, so a
 * credential riding in the link is neither matched nor shown.
 */
export function promptLinkRepoRemote(value: string | undefined): string | undefined {
  if (!value) return undefined
  let text = value.trim()
  if (text.startsWith("<") && text.endsWith(">")) text = text.slice(1, -1).trim()
  if (!text || /[\s\\]/.test(text) || /^[a-z]:/i.test(text)) return undefined
  let host: string
  let path: string
  const scp = /^[^/@]+@([^/:]+):(.+)$/.exec(text)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url: URL
    try { url = new URL(text) } catch { return undefined }
    if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return undefined
    host = url.hostname
    path = url.pathname
  } else if (scp) {
    host = scp[1]!
    path = scp[2]!
  } else {
    const slash = text.indexOf("/")
    if (slash < 0) return undefined
    host = text.slice(0, slash)
    path = text.slice(slash + 1)
    // A plain `owner/repo` or folder path has no dotted host segment.
    if (!host.includes(".")) return undefined
  }
  // A query or fragment on a bare or scp-like value is not part of the
  // origin, and can carry a credential that must never match or show.
  path = path.split(/[?#]/)[0]!
  host = host.toLowerCase().split(":")[0]!.replace(/^www\./, "")
  host = HOST_ALIASES[host] ?? host
  if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.endsWith(".")) return undefined
  let segments: string[]
  try {
    segments = path.split("/").filter(Boolean).map(segment => decodeURIComponent(segment).toLowerCase())
  } catch { return undefined }
  if (TWO_SEGMENT_HOSTS.has(host)) segments = segments.slice(0, 2)
  else if (host === "gitlab.com") {
    const marker = segments.indexOf("-")
    if (marker >= 0) segments = segments.slice(0, marker)
  }
  if (segments.length < 2) return undefined
  segments[segments.length - 1] = segments[segments.length - 1]!.replace(/\.git$/, "")
  // A separator that only appears after decoding (%2F, %3F) was one segment
  // in the link, so joining it would name a different origin than the link
  // wrote and could match another project. Refuse it instead.
  if (segments.some(segment => !segment || segment === "." || segment === ".." || /[\u0000-\u001f\u007f@/\\?#]/.test(segment)))
    return undefined
  return `${host}/${segments.join("/")}`
}

/** How a named repo reads in a refusal: its origin, never a credential. */
export function promptLinkRepoLabel(value: string): string {
  return promptLinkRepoRemote(value)
    ?? value.split(/[?#]/)[0]!.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, "$1").replace(/^[^/@]+@/, "")
}

export interface PromptLinkProjectLike {
  id: string
  name: string
  path: string
  /** The project's normalized origin, as the daemon reports it. */
  repo?: { remote?: string | null } | null
  /** A group project's member origins. */
  repos?: readonly { remote?: string | null }[] | null
}

/**
 * The project a prompt link names, or undefined. A vendor URL matches
 * only the project whose origin it is, group members included, and
 * never falls back to a same-named project from another owner or host.
 * A plain name or path matches by id, name, or path as before.
 */
export function findPromptLinkProject<T extends PromptLinkProjectLike>(
  projects: readonly T[],
  repo: string | undefined,
): T | undefined {
  if (!repo) return undefined
  const remote = promptLinkRepoRemote(repo)
  if (remote)
    return projects.find(project =>
      project.repo?.remote?.toLowerCase() === remote
      || project.repos?.some(member => member.remote?.toLowerCase() === remote))
  const wanted = repo.toLowerCase()
  return projects.find(project =>
    project.id.toLowerCase() === wanted
    || project.name.toLowerCase() === wanted
    || project.path.toLowerCase() === wanted
    || project.path.toLowerCase().endsWith(`/${wanted}`))
}

/** Build a prompt link. Invisible characters are stripped before sharing. */
export function promptLinkHref(link: Omit<PromptLink, "removedInvisible">): string {
  const params = new URLSearchParams({ text: cap(link.text.replace(INVISIBLE, ""), PROMPT_LINK_MAX) })
  if (link.repo) params.set("repo", link.repo)
  if (link.provider) params.set("provider", link.provider)
  if (link.model) params.set("model", link.model)
  if (link.pullRequest) params.set("pr", link.pullRequest)
  return `koko://prompt?${params}`
}

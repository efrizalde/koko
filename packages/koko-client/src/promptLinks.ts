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
const clean = (value: string | null, max: number) => {
  const text = (value ?? "").replace(INVISIBLE, "").trim().slice(0, max)
  return text || undefined
}

/** A prompt carried by a link: invisible characters stripped, length capped, removals counted. */
export function cleanLinkPrompt(raw: string): { text: string; removedInvisible: number } {
  return {
    text: raw.replace(INVISIBLE, "").slice(0, PROMPT_LINK_MAX),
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
  if (url.protocol !== "koko:" || url.hostname !== "prompt" || (url.pathname && url.pathname !== "/")) return null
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

/** Build a prompt link. Invisible characters are stripped before sharing. */
export function promptLinkHref(link: Omit<PromptLink, "removedInvisible">): string {
  const params = new URLSearchParams({ text: link.text.replace(INVISIBLE, "").slice(0, PROMPT_LINK_MAX) })
  if (link.repo) params.set("repo", link.repo)
  if (link.provider) params.set("provider", link.provider)
  if (link.model) params.set("model", link.model)
  if (link.pullRequest) params.set("pr", link.pullRequest)
  return `koko://prompt?${params}`
}

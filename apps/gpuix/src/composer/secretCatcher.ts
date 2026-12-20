// The pasted-secret catcher: finds an API key or token in text that was just inserted into the composer.
//
// Prefix rules decide (a known prefix at a word boundary with the length real keys have); entropy is only a second
// signal, for a long value right after `KEY=`, `TOKEN:` and the like. Nothing here keeps or logs a value: matches are
// returned to the caller, which holds them in memory until the person chooses.
//
// Not flagged on purpose: git SHAs, UUIDs, paths, plain URLs, test keys (`sk_test_`, `pk_`) and documentation
// placeholders (`user:password@host`).

export interface SecretMatch {
  /** The range in the text to replace with the chip. Covers `NAME=` and quotes when the key was pasted as an assignment. */
  start: number
  end: number
  /** The secret itself (without a `NAME=` prefix or quotes). */
  value: string
  /** "Anthropic", "GitHub", … for the strip's second line; "a key" when only entropy decided. */
  provider: string
  /** The variable name to store it under, valid for the daemon (`^[A-Z_][A-Z0-9_]*$`). */
  name: string
}

/** Fewer inserted characters than this are never a pasted secret. */
export const MIN_INSERT = 16

interface Rule { provider: string; name: string; pattern: RegExp }

// Lookbehind keeps a rule from matching inside a longer word, and `-`/`_` count as word characters in keys.
const B = String.raw`(?<![A-Za-z0-9_-])`
// More specific prefixes first: an Anthropic key also starts with `sk-`.
const RULES: Rule[] = [
  { provider: 'Anthropic', name: 'ANTHROPIC_API_KEY', pattern: new RegExp(String.raw`${B}sk-ant-[A-Za-z0-9_-]{80,}`) },
  { provider: 'OpenAI', name: 'OPENAI_API_KEY', pattern: new RegExp(String.raw`${B}sk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{40,}`) },
  { provider: 'GitHub', name: 'GITHUB_TOKEN', pattern: new RegExp(String.raw`${B}gh[pousr]_[A-Za-z0-9]{36,}`) },
  { provider: 'GitHub', name: 'GITHUB_TOKEN', pattern: new RegExp(String.raw`${B}github_pat_[A-Za-z0-9_]{60,}`) },
  { provider: 'AWS', name: 'AWS_ACCESS_KEY_ID', pattern: new RegExp(String.raw`${B}(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])`) },
  { provider: 'Slack', name: 'SLACK_BOT_TOKEN', pattern: new RegExp(String.raw`${B}xox[abposr]-[A-Za-z0-9-]{10,}`) },
  { provider: 'GitLab', name: 'GITLAB_TOKEN', pattern: new RegExp(String.raw`${B}glpat-[A-Za-z0-9_-]{20,}`) },
  { provider: 'Stripe', name: 'STRIPE_SECRET_KEY', pattern: new RegExp(String.raw`${B}sk_live_[A-Za-z0-9]{24,}`) },
  { provider: 'Stripe', name: 'STRIPE_RESTRICTED_KEY', pattern: new RegExp(String.raw`${B}rk_live_[A-Za-z0-9]{24,}`) },
  { provider: 'Google', name: 'GOOGLE_API_KEY', pattern: new RegExp(String.raw`${B}AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])`) },
]

/** A PEM private key block, through its END line (or to the end of the text when the paste stops short). */
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/
const JWT = new RegExp(String.raw`${B}eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`)
/** `scheme://user:password@host`: the whole URL is stored, because the URL is the value people need. */
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]+)@[^\s]+/i
/** `NAME_KEY=value`, `export API_TOKEN: "value"`, `password = value`. */
const ASSIGNMENT = /(?<![A-Za-z0-9_])(?:export\s+)?([A-Za-z][A-Za-z0-9_]*?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?))\s*[=:]\s*(["']?)([^\s"']{32,})\2/i
/** Passwords in a documentation example are not secrets. */
const PLACEHOLDER_PASSWORD = /^(?:password|passwd|pass|secret|changeme|change-me|example|x{3,}|\*+|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|your[-_ ]?\w*|redacted|user|test)$/i
/** A left-hand side that says nothing about the service (`key=…`), so the prefix's own name is better. */
const GENERIC_NAME = /^(?:API_?)?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/

const TEST_KEY = /^(?:sk_test_|pk_test_|pk_live_|rk_test_|sk-test)/i
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Shannon entropy in bits per character. */
export function entropy(text: string): number {
  if (!text) return 0
  const counts = new Map<string, number>()
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) { const p = count / text.length; bits -= p * Math.log2(p) }
  return bits
}

/** A long value that looks random: hex above 3 bits/char, anything else above 4. Paths, URLs, SHAs and UUIDs never are. */
export function looksRandom(value: string): boolean {
  if (SHA.test(value) || UUID.test(value) || TEST_KEY.test(value)) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[~.\\]/.test(value)) return false
  if (value.includes('/') && !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false // a path
  const hex = /^[0-9a-f]+$/i.test(value)
  return entropy(value) >= (hex ? 3 : 4)
}

/** A valid variable name from anything name-like: `apiKey` → `API_KEY`, `my-token` → `MY_TOKEN`. Null when nothing is left. */
export function toEnvName(raw: string): string | null {
  const name = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  if (!name || name.length > 128) return null
  return /^[0-9]/.test(name) ? `_${name}` : name
}

/** The `NAME=` (or `export NAME: "`) right before `at`, with where it starts; null when the value stands alone. */
function assignmentBefore(text: string, at: number): { name: string | null; start: number } | null {
  const lead = text.slice(Math.max(0, at - 200), at)
  const match = /(?:^|[\s;,])((?:export\s+)?([A-Za-z][A-Za-z0-9_.-]*)\s*([=:])\s*["']?)$/.exec(lead)
  if (!match) return null
  // "here it is: sk-…" is prose, not an assignment: the left side has to look like a variable name.
  const raw = match[2]!
  if (!(/[_.-]/.test(raw) || /key|token|secret|passw|credential|auth|api/i.test(raw) || (match[3] === '=' && /^[A-Z0-9]{3,}$/.test(raw)))) return null
  const name = toEnvName(match[2]!)
  return { name: name && !GENERIC_NAME.test(name) ? name : null, start: at - match[1]!.length }
}

/** Every secret in `text` whose value overlaps the character range `[from, to)` (the inserted run), in text order.
 * Overlapping readings of one run (an assignment and the bare key inside it) count once: the earliest, longest wins. */
export function findSecrets(text: string, from = 0, to = text.length): SecretMatch[] {
  const found: SecretMatch[] = []
  const add = (index: number, value: string, provider: string, name: string, assignment: { name: string | null; start: number } | null = assignmentBefore(text, index)) => {
    if (index + value.length <= from || index >= to) return
    const start = assignment?.start ?? index
    let end = index + value.length
    // The quotes around an assigned value go with it.
    const quote = text[index - 1]
    if (assignment && (quote === '"' || quote === "'") && text[end] === quote) end++
    found.push({ start, end, value, provider, name: assignment?.name ?? name })
  }

  const all = (pattern: RegExp) => text.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))
  for (const rule of RULES) {
    for (const match of all(rule.pattern)) if (!TEST_KEY.test(match[0])) add(match.index, match[0], rule.provider, rule.name)
  }
  for (const pem of all(PRIVATE_KEY)) add(pem.index, pem[0].trimEnd(), 'a private key', 'PRIVATE_KEY', null)
  for (const jwt of all(JWT)) if (jwt[0].length >= 100) add(jwt.index, jwt[0], 'a JWT', 'JWT')
  for (const url of all(URL_CREDENTIALS)) {
    if (!PLACEHOLDER_PASSWORD.test(safeDecode(url[1]!))) add(url.index, url[0], 'a service URL', /^(?:postgres|postgresql|mysql|mongodb|redis|amqp)/i.test(url[0]) ? 'DATABASE_URL' : 'SERVICE_URL')
  }
  for (const assignment of all(ASSIGNMENT)) {
    if (!looksRandom(assignment[3]!)) continue
    const value = assignment[3]!, valueAt = assignment.index + assignment[0].length - assignment[2]!.length - value.length
    const name = toEnvName(assignment[1]!) ?? 'API_KEY'
    add(valueAt, value, 'a key', name, { name, start: assignment.index })
  }

  // The earliest wins; on a tie the longer match (the assignment over its bare value). A run already claimed
  // by an accepted match is not a second key.
  const accepted: SecretMatch[] = []
  for (const match of found.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (accepted.length && match.start < accepted[accepted.length - 1]!.end) continue
    accepted.push(match)
  }
  return accepted
}

/** The first secret in `text` whose value overlaps `[from, to)`, or null. */
export function findSecret(text: string, from = 0, to = text.length): SecretMatch | null {
  return findSecrets(text, from, to)[0] ?? null
}

/**
 * The hits that are newly held next to the keys already waiting: a value the person already chose to keep as
 * text is not flagged again, and re-reading a run that is already held does not hold it twice. A suggested
 * name another held key already carries gets a `_2`, `_3`… suffix, so each key's choice in the name form is
 * its own; the name stays editable there.
 */
export function newHeldSecrets(held: readonly SecretMatch[], hits: readonly SecretMatch[], kept: ReadonlySet<string>): SecretMatch[] {
  const names = new Set(held.map(match => match.name))
  const fresh: SecretMatch[] = []
  for (const hit of hits) {
    if (kept.has(hit.value)) continue
    if ([...held, ...fresh].some(match => match.value === hit.value && match.start === hit.start && match.end === hit.end)) continue
    let name = hit.name
    for (let n = 2; names.has(name); n++) name = `${hit.name.slice(0, 124)}_${n}`
    names.add(name)
    fresh.push(name === hit.name ? hit : { ...hit, name })
  }
  return fresh
}

/**
 * Where each held key sits in `text` now, aligned with `held`: null for a key that was deleted or edited
 * into something else, so resolving or removing one never releases another. Identical values pair with the
 * nearest occurrence, so keeping the first of two copies leaves the second held at its own range.
 */
export function relocateHeldSecrets(held: readonly SecretMatch[], text: string): (SecretMatch | null)[] {
  const occurrences = findSecrets(text)
  const used = new Set<number>()
  return held.map(match => {
    let best = -1
    for (let i = 0; i < occurrences.length; i++) {
      if (used.has(i) || occurrences[i]!.value !== match.value) continue
      if (best < 0 || Math.abs(occurrences[i]!.start - match.start) < Math.abs(occurrences[best]!.start - match.start)) best = i
    }
    if (best < 0) return null
    used.add(best)
    const found = occurrences[best]!
    return found.start === match.start && found.end === match.end ? match : { ...match, start: found.start, end: found.end }
  })
}

const safeDecode = (value: string) => { try { return decodeURIComponent(value) } catch { return value } }

const DIFF_CHUNK = 2048
/**
 * What `next` inserted compared to `previous`: the common prefix and suffix are kept, the rest is the insert.
 * A replacement counts (selecting text and pasting a key over it, even over longer text); `null` when nothing new is there (a deletion, or no change).
 */
export function insertedRange(previous: string, next: string): { start: number; end: number } | null {
  if (next.startsWith(previous)) return next.length === previous.length ? null : { start: previous.length, end: next.length }
  if (previous.startsWith(next)) return null
  const max = Math.min(previous.length, next.length)
  let start = 0
  // Compare large matching runs natively in chunks, then finish inside the first differing chunk.
  while (start + DIFF_CHUNK <= max && previous.slice(start, start + DIFF_CHUNK) === next.slice(start, start + DIFF_CHUNK)) start += DIFF_CHUNK
  while (start < max && previous.charCodeAt(start) === next.charCodeAt(start)) start++
  let tail = 0
  const remaining = max - start
  while (tail + DIFF_CHUNK <= remaining) {
    const fromPrevious = previous.length - tail - DIFF_CHUNK
    const fromNext = next.length - tail - DIFF_CHUNK
    if (previous.slice(fromPrevious, fromPrevious + DIFF_CHUNK) !== next.slice(fromNext, fromNext + DIFF_CHUNK)) break
    tail += DIFF_CHUNK
  }
  while (tail < max - start && previous.charCodeAt(previous.length - 1 - tail) === next.charCodeAt(next.length - 1 - tail)) tail++
  const end = next.length - tail
  return end > start ? { start, end } : null
}

export function scanInsert(next: string, range: { start: number; end: number } | null): SecretMatch | null {
  return scanInsertedSecrets(next, range)[0] ?? null
}

/** Every recognized key in one insert: a paste of two keys holds both, never just the first. */
export function scanInsertedSecrets(next: string, range: { start: number; end: number } | null): SecretMatch[] {
  if (!range || range.end - range.start < MIN_INSERT) return []
  return findSecrets(next, range.start, range.end)
}

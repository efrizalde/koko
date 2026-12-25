// Multi-forge PR & issue Markdown normalization: adapts GitLab, Bitbucket, Gitea/Forgejo,
// Azure DevOps, and GitHub HTML extensions into clean CommonMark / GFM rendered by FencedMarkdown.

export type ForgeKind = 'github' | 'gitlab' | 'bitbucket' | 'gitea' | 'azure' | 'generic'

export interface ForgeInfo {
  forge: ForgeKind
  repoBase?: string
  origin?: string
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const ADMONITION_OPEN_RE = /^ {0,3}:::[ \t]*(mermaid|note|tip|important|warning|caution)\b(.*)$/i
const ADMONITION_CLOSE_RE = /^ {0,3}:::[ \t]*$/
const TOC_LINE_RE = /^ {0,3}(?:\[\[_TOC_\]\]|\[TOC\])[ \t]*$/i

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ', j: 'ʲ', k: 'ᵏ', l: 'ˡ',
  m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
}
const SUBSCRIPTS: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
}

const EMOJI: ReadonlyMap<string, string> = new Map([
  ['+1', '👍'], ['thumbsup', '👍'], ['-1', '👎'], ['thumbsdown', '👎'],
  ['white_check_mark', '✅'], ['check', '✅'], ['heavy_check_mark', '✔️'], ['x', '❌'],
  ['warning', '⚠️'], ['rotating_light', '🚨'], ['boom', '💥'], ['fire', '🔥'],
  ['rocket', '🚀'], ['sparkles', '✨'], ['tada', '🎉'], ['star', '⭐'],
  ['heart', '❤️'], ['bug', '🐛'], ['ambulance', '🚑'], ['construction', '🚧'],
  ['memo', '📝'], ['pencil', '✏️'], ['pencil2', '✏️'], ['bulb', '💡'],
  ['eyes', '👀'], ['thinking', '🤔'], ['lock', '🔒'], ['unlock', '🔓'],
  ['zap', '⚡'], ['hammer', '🔨'], ['wrench', '🔧'], ['gear', '⚙️'],
  ['recycle', '♻️'], ['package', '📦'], ['art', '🎨'], ['label', '🏷️'],
  ['bookmark', '🔖'], ['pushpin', '📌'], ['link', '🔗'], ['clipboard', '📋'],
  ['mag', '🔍'], ['shield', '🛡️'], ['hourglass', '⏳'], ['hourglass_flowing_sand', '⏳'],
  ['arrow_up', '⬆️'], ['arrow_down', '⬇️'], ['arrow_left', '⬅️'], ['arrow_right', '➡️'],
  ['info', 'ℹ️'], ['information_source', 'ℹ️'], ['question', '❓'], ['grey_question', '❔'],
  ['exclamation', '❗'], ['ship', '🚢'], ['green_circle', '🟢'], ['red_circle', '🔴'], ['yellow_circle', '🟡'],
])

/** Infers the git forge and repository base URL from a pull request or issue URL. */
export function detectForge(rawUrl?: string): ForgeInfo {
  if (!rawUrl) return { forge: 'generic' }
  let url: URL
  try { url = new URL(rawUrl) } catch { return { forge: 'generic' } }
  const origin = url.origin
  const host = url.hostname.toLowerCase()
  const p = url.pathname

  const glMarker = p.indexOf('/-/')
  if (glMarker > 0 || host === 'gitlab.com' || host.includes('gitlab')) {
    const repoPath = glMarker > 0 ? p.slice(0, glMarker) : p.split('/').filter(Boolean).slice(0, 2).join('/')
    return { forge: 'gitlab', origin, repoBase: repoPath.startsWith('/') ? `${origin}${repoPath}` : `${origin}/${repoPath}` }
  }
  if (host === 'github.com' || host.includes('github') || /\/(?:pull|issues)\/\d+/.test(p)) {
    const parts = p.split('/').filter(Boolean)
    const repoBase = parts.length >= 2 ? `${origin}/${parts[0]}/${parts[1]}` : origin
    return { forge: 'github', origin, repoBase }
  }
  if (host === 'bitbucket.org' || host.includes('bitbucket') || /\/pull-requests\/\d+/.test(p)) {
    const idx = p.search(/\/(?:pull-requests|issues)\//)
    const repoPath = idx > 0 ? p.slice(0, idx) : p.split('/').filter(Boolean).slice(0, 2).join('/')
    return { forge: 'bitbucket', origin, repoBase: repoPath.startsWith('/') ? `${origin}${repoPath}` : `${origin}/${repoPath}` }
  }
  if (host === 'codeberg.org' || host.includes('gitea') || host.includes('forgejo') || /\/pulls\/\d+/.test(p)) {
    const idx = p.search(/\/(?:pulls|issues)\//)
    const repoPath = idx > 0 ? p.slice(0, idx) : p.split('/').filter(Boolean).slice(0, 2).join('/')
    return { forge: 'gitea', origin, repoBase: repoPath.startsWith('/') ? `${origin}${repoPath}` : `${origin}/${repoPath}` }
  }
  if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com') || p.includes('/_git/')) {
    const m = /^(.*?\/_git\/[^/]+)/.exec(p)
    return { forge: 'azure', origin, ...(m ? { repoBase: `${origin}${m[1]}` } : {}) }
  }
  return { forge: 'generic', origin }
}

function mapScript(text: string, table: Record<string, string>, fallbackPrefix: string): string {
  const clean = text.trim()
  if (!clean) return ''
  let out = ''
  for (const ch of clean) {
    const mapped = table[ch]
    if (!mapped) return fallbackPrefix ? `${fallbackPrefix}(${clean})` : clean
    out += mapped
  }
  return out
}

function headingSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
}

function cleanCellHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, c: string) => `\`${c.trim()}\``)
    .replace(/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_, h1: string, h2: string, label: string) => `[${label.replace(/<[^>]+>/g, '').trim()}](${h1 || h2})`)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim()
}

function convertHtmlTable(raw: string): string {
  if (/<table\b/i.test(raw.slice(6))) return raw
  if (/\b(?:colspan|rowspan)\s*=\s*["']?[2-9]/i.test(raw)) return raw
  const rows: string[][] = []
  let hasTh = false
  for (const rowMatch of raw.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells: string[] = []
    for (const cellMatch of rowMatch[1]!.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      if (cellMatch[1]!.toLowerCase() === 'th') hasTh = true
      cells.push(cleanCellHtml(cellMatch[2]!))
    }
    if (cells.length) rows.push(cells)
  }
  if (!rows.length) return raw
  const cols = Math.max(...rows.map(r => r.length))
  if (cols === 0) return raw
  const padRow = (r: string[]) => {
    const copy = r.slice()
    while (copy.length < cols) copy.push('')
    return `| ${copy.join(' | ')} |`
  }
  const header = hasTh ? padRow(rows[0]!) : `| ${Array.from({ length: cols }, () => '').join(' | ')} |`
  const sep = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`
  const body = (hasTh ? rows.slice(1) : rows).map(padRow)
  return `\n${[header, sep, ...body].join('\n')}\n`
}

function issueLink(info: ForgeInfo, num: string): string | null {
  if (!info.repoBase) return null
  if (info.forge === 'gitlab') return `${info.repoBase}/-/issues/${num}`
  if (info.forge === 'azure') return `${info.repoBase}/../_workitems/edit/${num}`
  return `${info.repoBase}/issues/${num}`
}

function mrLink(info: ForgeInfo, num: string): string | null {
  if (!info.repoBase || info.forge !== 'gitlab') return null
  return `${info.repoBase}/-/merge_requests/${num}`
}

function commitLink(info: ForgeInfo, sha: string): string | null {
  if (!info.repoBase) return null
  if (info.forge === 'gitlab') return `${info.repoBase}/-/commit/${sha}`
  if (info.forge === 'bitbucket') return `${info.repoBase}/commits/${sha}`
  return `${info.repoBase}/commit/${sha}`
}

/** Transforms plain prose outside code spans, links, and HTML tags (emojis, GitLab labels, references, SHAs). */
function transformInlineProse(segment: string, info: ForgeInfo): string {
  let out = segment
    .replace(/:([a-z0-9_+-]+):/gi, (full, name: string) => EMOJI.get(name.toLowerCase()) ?? full)

  if (info.forge === 'gitlab') {
    out = out
      .replace(/(^|[\s(])~"([^"\n]+)"/g, '$1`$2`')
      .replace(/(^|[\s(])~([A-Za-z][A-Za-z0-9_:-]*)/g, '$1`$2`')
  }

  if (info.repoBase) {
    if (info.forge === 'gitlab') {
      out = out.replace(/(^|[\s(])!(\d{1,8})\b/g, (full, lead: string, num: string) => {
        const href = mrLink(info, num)
        return href ? `${lead}[!${num}](${href})` : full
      })
    }
    out = out.replace(/(^|[\s(])#(\d{1,8})\b/g, (full, lead: string, num: string) => {
      const href = issueLink(info, num)
      return href ? `${lead}[#${num}](${href})` : full
    })
    if (info.origin) {
      // A bot suffix (`@name[bot]`) or a package scope (`@acme/pkg`) has no
      // profile at the handle, so both stay plain text, whole and unlinked.
      // The hyphen guard stops a shorter handle linking out of either one.
      out = out.replace(/(^|[\s(])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\b(?!\[bot\])(?!\/)(?![-][A-Za-z0-9])/g, (full, lead: string, handle: string) => {
        return `${lead}[@${handle}](${info.origin}/${handle})`
      })
    }
    // A hex sequence links only standing alone as a commit reference: not inside a UUID, a
    // filename, a path, a tag, a range, or an email address, where what follows (or precedes)
    // it is part of a larger token. Sentence punctuation after it still links.
    out = out.replace(/(^|[^0-9A-Za-z_/\\.@-])([0-9a-f]{7,40})(?![0-9A-Za-z_/\\@-])(?!\.[0-9A-Za-z_])(?!\.\.)/g, (full, lead: string, sha: string) => {
      if (!/\d/.test(sha) || !/[a-f]/.test(sha)) return full
      const href = commitLink(info, sha)
      return href ? `${lead}[\`${sha.slice(0, 7)}\`](${href})` : full
    })
  }
  return out
}

function scanInlineLine(line: string, info: ForgeInfo): string {
  let out = ''
  let plainStart = 0
  let i = 0
  const flushPlain = (end: number) => {
    if (end > plainStart) out += transformInlineProse(line.slice(plainStart, end), info)
    plainStart = end
  }

  while (i < line.length) {
    const ch = line[i]!
    if (ch === '\\') { i += 2; continue }
    if (ch === '`') {
      flushPlain(i)
      let ticks = 0
      while (line[i + ticks] === '`') ticks++
      let close = -1
      for (let j = i + ticks; j < line.length; j++) {
        if (line[j] !== '`') continue
        let run = 0
        while (line[j + run] === '`') run++
        if (run === ticks) { close = j + run; break }
        j += run - 1
      }
      const end = close < 0 ? i + ticks : close
      out += line.slice(i, end)
      i = end
      plainStart = end
      continue
    }
    // Skip `[...](...)` Markdown links/images, HTML `<tags>`, and bare `https?://...` URLs.
    if (ch === '[' && !(line[i + 1] === '^')) {
      const mid = line.indexOf('](', i + 1)
      if (mid > i) {
        let depth = 1
        let j = mid + 2
        while (j < line.length && depth > 0) {
          if (line[j] === '\\') { j += 2; continue }
          if (line[j] === '(') depth++
          else if (line[j] === ')') depth--
          j++
        }
        if (depth === 0) {
          flushPlain(i)
          out += line.slice(i, j)
          i = j
          plainStart = j
          continue
        }
      }
    }
    if (ch === '<') {
      const end = line.indexOf('>', i + 1)
      if (end > i && /^<\/?[a-zA-Z]|^https?:\/\//i.test(line.slice(i + 1, end))) {
        flushPlain(i)
        out += line.slice(i, end + 1)
        i = end + 1
        plainStart = i
        continue
      }
    }
    if (line.startsWith('http://', i) || line.startsWith('https://', i)) {
      flushPlain(i)
      let j = i
      while (j < line.length && !/[\s<>\])"']/.test(line[j]!)) j++
      out += line.slice(i, j)
      i = j
      plainStart = j
      continue
    }
    i++
  }
  flushPlain(line.length)
  return out
}

function protectCodeSpans(text: string): { masked: string; spans: string[] } {
  if (!text.includes('`')) return { masked: text, spans: [] }
  const spans: string[] = []
  let masked = ''
  let i = 0
  while (i < text.length) {
    if (text[i] === '\\' && text[i + 1] === '`') {
      masked += text.slice(i, i + 2)
      i += 2
      continue
    }
    if (text[i] === '`') {
      let ticks = 0
      while (text[i + ticks] === '`') ticks++
      let close = -1
      for (let j = i + ticks; j < text.length; j++) {
        if (text[j] !== '`') continue
        let run = 0
        while (text[j + run] === '`') run++
        if (run === ticks) { close = j + run; break }
        j += run - 1
      }
      if (close > i) {
        const idx = spans.length
        spans.push(text.slice(i, close))
        masked += `\uE000CODE${idx}\uE001`
        i = close
        continue
      }
      masked += text.slice(i, i + ticks)
      i += ticks
      continue
    }
    masked += text[i]
    i++
  }
  return { masked, spans }
}

function normalizeProseChunk(text: string, info: ForgeInfo, tocMarkdown: string | null, hardBreaks: boolean): string {
  const { masked, spans } = protectCodeSpans(text)
  let out = masked
    // Strip HTML comments outside code fences and code spans.
    .replace(/<!--[\s\S]*?-->/g, '')
    // Extract fallback <img> from <picture> blocks so githubSegments renders the image cleanly.
    .replace(/<picture\b[^>]*>([\s\S]*?)<\/picture>/gi, (_full, inner: string) => {
      const img = /<img\b[^>]*>/i.exec(inner)
      return img ? img[0] : ''
    })
    // Convert simple HTML tables into GFM tables so native TableBlock draws them.
    .replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, convertHtmlTable)
    .replace(/<kbd\b[^>]*>([^<\n]+)<\/kbd>/gi, '`$1`')
    .replace(/<sup\b[^>]*>([^<\n]+)<\/sup>/gi, (_f, inner: string) => mapScript(inner, SUPERSCRIPTS, '^'))
    .replace(/<sub\b[^>]*>([^<\n]+)<\/sub>/gi, (_f, inner: string) => mapScript(inner, SUBSCRIPTS, '_'))

  if (info.forge === 'gitlab' && info.repoBase) {
    out = out
      .replace(/\]\(\/uploads\/([^)\s]+)\)/g, `](${info.repoBase}/uploads/$1)`)
      .replace(/((?:src|href)\s*=\s*["'])\/uploads\//gi, `$1${info.repoBase}/uploads/`)
  }

  if (spans.length) {
    out = out.replace(/\uE000CODE(\d+)\uE001/g, (_m, n: string) => spans[Number(n)] ?? '')
  }

  const lines = out.split('\n')
  const rendered: string[] = []
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!
    if (TOC_LINE_RE.test(line)) {
      if (tocMarkdown) rendered.push(tocMarkdown)
      continue
    }
    const isTableLine = /^\s*\|/.test(line)
    if (/<br\s*\/?>/i.test(line)) {
      line = line.replace(/<br\s*\/?>/gi, isTableLine ? ' ' : '  \n')
    }
    line = scanInlineLine(line, info)
    if (
      hardBreaks &&
      i + 1 < lines.length &&
      line.trim() !== '' &&
      lines[i + 1]!.trim() !== '' &&
      !/^ {0,3}(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>|```|~~~|<|[|])/.test(line) &&
      !/^ {0,3}(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>|```|~~~|<|[|]|={3,}|-{3,})/.test(lines[i + 1]!) &&
      !/ {2}$/.test(line)
    ) {
      line = `${line}  `
    }
    rendered.push(line)
  }
  return rendered.join('\n')
}

/**
 * Formats pull request, issue, or review comment Markdown across GitHub, GitLab, Bitbucket, Gitea/Forgejo,
 * and Azure DevOps while leaving fenced code blocks and inline code spans intact.
 */
export function formatForgeMarkdown(
  source: string,
  opts?: { url?: string; forge?: ForgeKind; hardBreaks?: boolean },
): string {
  const normalized = source.replace(/\r\n/g, '\n')
  if (!normalized) return ''
  const detected = detectForge(opts?.url)
  const info: ForgeInfo = opts?.forge ? { ...detected, forge: opts.forge } : detected
  const hardBreaks = opts?.hardBreaks ?? false

  // Pre-scan headings outside fences when TOC macro is requested.
  let tocMarkdown: string | null = null
  if (normalized.includes('[TOC]') || normalized.includes('[[_TOC_]]')) {
    const headings: string[] = []
    let scanFence: { char: string; len: number } | null = null
    for (const line of normalized.split('\n')) {
      const fm = FENCE_RE.exec(line)
      if (scanFence) {
        if (fm && fm[1]![0] === scanFence.char && fm[1]!.length >= scanFence.len && !fm[2]!.trim()) scanFence = null
        continue
      }
      if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) {
        scanFence = { char: fm[1]![0]!, len: fm[1]!.length }
        continue
      }
      const h = /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*$/.exec(line)
      if (h) {
        const rawText = h[1]!.trim()
        const { masked, spans } = protectCodeSpans(rawText)
        const expanded = masked.replace(/:([a-z0-9_+-]+):/gi, (full, name: string) => EMOJI.get(name.toLowerCase()) ?? full)
        const text = spans.length ? expanded.replace(/\uE000CODE(\d+)\uE001/g, (_m, n: string) => spans[Number(n)] ?? '') : expanded
        const slug = headingSlug(text)
        if (slug) headings.push(`- [${text}](#${slug})`)
      }
    }
    if (headings.length) tocMarkdown = headings.join('\n')
  }

  const lines = normalized.split('\n')
  const pieces: string[] = []
  let prose: string[] = []
  const flushProse = () => {
    if (!prose.length) return
    pieces.push(normalizeProseChunk(prose.join('\n'), info, tocMarkdown, hardBreaks))
    prose = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fm = FENCE_RE.exec(line)
    if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) {
      flushProse()
      const marker = fm[1]!
      let close = i + 1
      while (close < lines.length) {
        const end = FENCE_RE.exec(lines[close]!)
        if (end && end[1]![0] === marker[0] && end[1]!.length >= marker.length && !end[2]!.trim()) break
        close++
      }
      pieces.push(lines.slice(i, Math.min(close + 1, lines.length)).join('\n'))
      i = close
      continue
    }

    const adm = ADMONITION_OPEN_RE.exec(line)
    if (adm) {
      let close = i + 1
      while (close < lines.length && !ADMONITION_CLOSE_RE.test(lines[close]!)) close++
      if (close < lines.length) {
        flushProse()
        const kind = adm[1]!.toLowerCase()
        const bodyLines = lines.slice(i + 1, close)
        if (kind === 'mermaid') {
          pieces.push(['```mermaid', ...bodyLines, '```'].join('\n'))
        } else {
          const alertKind = kind.toUpperCase()
          const extraTitle = adm[2]!.trim()
          const formattedBody = normalizeProseChunk(bodyLines.join('\n'), info, tocMarkdown, hardBreaks)
          const quoted = [
            `> [!${alertKind}]`,
            ...(extraTitle ? [`> **${extraTitle}**`, '>'] : []),
            ...formattedBody.split('\n').map(l => (l ? `> ${l}` : '>')),
          ].join('\n')
          pieces.push(quoted)
        }
        i = close
        continue
      }
    }

    prose.push(line)
  }
  flushProse()
  return pieces.join('\n')
}

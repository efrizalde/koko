// Rich paste into the composer: when the clipboard carries an HTML flavor
// beside its plain text, links (and the list structure around them) come
// back as Markdown instead of being silently dropped. The HTML is only
// trusted when its text matches the plain flavor line for line, allowing a
// list marker ("1. ", "• ") at the start of a plain line that the rich text
// itself does not carry: copying apps write those markers into the plain
// flavor, and matching against them used to desync every link in the paste.
// A marker the person actually typed as content is in the rich text too, so
// it survives; anything that does not line up pastes as plain text, exactly
// as before.

interface Node {
  tag: string
  attrs: Record<string, string>
  children: (Node | string)[]
}

const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'col', 'source'])
const SKIP = new Set(['head', 'style', 'script', 'title', 'noscript', 'svg', 'template'])
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'tr', 'figure', 'figcaption', 'address', 'fieldset', 'form'])

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  bull: '•', middot: '·', laquo: '«', raquo: '»', deg: '°', plusmn: '±', times: '×', divide: '÷',
  frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹', sup2: '²', sup3: '³', micro: 'µ', para: '¶',
  sect: '§', dagger: '†', Dagger: '‡', permil: '‰', prime: '′', Prime: '″', euro: '€', pound: '£',
  yen: '¥', cent: '¢', curren: '¤', brvbar: '¦', uml: '¨', ordf: 'ª', ordm: 'º', iexcl: '¡', iquest: '¿',
  szlig: 'ß', agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ',
  ccedil: 'ç', egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í', icirc: 'î',
  iuml: 'ï', ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ', Agrave: 'À', Aacute: 'Á',
  Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å', AElig: 'Æ', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É',
  Ecirc: 'Ê', Euml: 'Ë', Igrave: 'Ì', Iacute: 'Í', Icirc: 'Î', Iuml: 'Ï', Ntilde: 'Ñ', Ograve: 'Ò',
  Oacute: 'Ó', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø', Ugrave: 'Ù', Uacute: 'Ú', Ucirc: 'Û',
  Uuml: 'Ü', Yacute: 'Ý', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', lambda: 'λ',
  mu: 'μ', pi: 'π', sigma: 'σ', tau: 'τ', phi: 'φ', omega: 'ω', Alpha: 'Α', Beta: 'Β', Gamma: 'Γ',
  Delta: 'Δ', Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Omega: 'Ω', infin: '∞', ne: '≠', le: '≤',
  ge: '≥', approx: '≈', minus: '−', lowast: '∗', radic: '√', prop: '∝', part: '∂', int: '∫',
  sum: '∑', prod: '∏', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔', check: '✓', cross: '✗',
  star: '★', hearts: '♥', spades: '♠', clubs: '♣', diams: '♦',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[body] ?? whole
  })
}

/** A small tolerant HTML tree: clipboard flavors are fragments, often with unclosed items and app-specific wrappers. */
function parseHtml(html: string): Node {
  const root: Node = { tag: '#root', attrs: {}, children: [] }
  const stack: Node[] = [root]
  const top = () => stack[stack.length - 1]!
  // Word and friends wrap the fragment in conditional comments; drop every comment first.
  const source = html.replace(/<!--[\s\S]*?-->/g, '')
  const token = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)|</g
  let match: RegExpExecArray | null
  while ((match = token.exec(source))) {
    const [, closing, rawTag, rawAttrs, selfClose, text] = match
    if (text !== undefined) { top().children.push(decodeEntities(text)); continue }
    if (!rawTag) { top().children.push('<'); continue }
    const tag = rawTag.toLowerCase()
    if (closing) {
      // Close the nearest matching open element, and anything left open inside it.
      for (let i = stack.length - 1; i > 0; i--) if (stack[i]!.tag === tag) { stack.length = i; break }
      continue
    }
    // A new item or paragraph implicitly closes the previous one.
    if ((tag === 'li' && top().tag === 'li') || (tag === 'p' && top().tag === 'p')) stack.pop()
    const attrs: Record<string, string> = {}
    for (const attr of (rawAttrs ?? '').matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g)) {
      attrs[attr[1]!.toLowerCase()] = decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? '')
    }
    const node: Node = { tag, attrs, children: [] }
    top().children.push(node)
    if (!VOID.has(tag) && !selfClose) stack.push(node)
  }
  return root
}

interface Line {
  md: string
  plain: string
  /** A list item: the plain flavor may carry its marker. */
  list?: boolean
  /** A heading or quote: the plain flavor may carry its Markdown prefix. */
  prefix?: string
}

interface Rendered {
  lines: Line[]
  links: number
}

const SAFE_HREF = /^(?:https?|mailto|tel):/i

function markdownLink(label: string, href: string): string | null {
  const target = href.trim()
  if (!SAFE_HREF.test(target)) return null
  const text = label.trim()
  if (!text) return null
  if (text === target) return target
  const destination = /[\s()]/.test(target) ? `<${target.replace(/</g, '%3C').replace(/>/g, '%3E')}>` : target
  return `[${text.replace(/([\\[\]])/g, '\\$1')}](${destination})`
}

/** Inline content as Markdown and as the plain text a copying app would write for it. */
function inline(nodes: (Node | string)[], state: { links: number }): { md: string; plain: string } {
  let md = '', plain = ''
  const add = (m: string, p: string) => { md += m; plain += p }
  for (const node of nodes) {
    if (typeof node === 'string') {
      const text = node.replace(/[ \t\r\n\f]+/g, ' ')
      add(text, text)
      continue
    }
    if (SKIP.has(node.tag)) continue
    if (node.tag === 'br') { add('\n', '\n'); continue }
    if (node.tag === 'img') { const alt = node.attrs.alt?.trim(); if (alt) add(alt, alt); continue }
    if (node.tag === 'input') continue
    const inner = inline(node.children, state)
    const trimmed = inner.md.trim()
    if (node.tag === 'a') {
      const link = node.attrs.href ? markdownLink(inner.plain.replace(/\s+/g, ' '), node.attrs.href) : null
      if (link) { state.links++; add(link, inner.plain) } else add(inner.md, inner.plain)
    } else if ((node.tag === 'strong' || node.tag === 'b') && trimmed) {
      add(`**${trimmed}**`, inner.plain)
    } else if ((node.tag === 'em' || node.tag === 'i') && trimmed) {
      add(`*${trimmed}*`, inner.plain)
    } else if ((node.tag === 'del' || node.tag === 's' || node.tag === 'strike') && trimmed) {
      add(`~~${trimmed}~~`, inner.plain)
    } else if (node.tag === 'code' && trimmed) {
      add(inner.plain.includes('`') ? `\`\` ${trimmed} \`\`` : `\`${trimmed}\``, inner.plain)
    } else {
      add(inner.md, inner.plain)
    }
  }
  return { md, plain }
}

/** Split inline content on its line breaks into trimmed lines, dropping empty edges. */
function splitLines(content: { md: string; plain: string }): { md: string; plain: string }[] {
  const mdLines = content.md.split('\n'), plainLines = content.plain.split('\n')
  const lines = mdLines.map((md, i) => ({ md: md.trim(), plain: (plainLines[i] ?? '').trim() }))
  while (lines.length && !lines[0]!.md && !lines[0]!.plain) lines.shift()
  while (lines.length && !lines[lines.length - 1]!.md && !lines[lines.length - 1]!.plain) lines.pop()
  return lines
}

function renderList(node: Node, depth: number, state: { links: number }): Line[] {
  const ordered = node.tag === 'ol'
  let number = ordered ? parseInt(node.attrs.start ?? '1', 10) || 1 : 0
  const lines: Line[] = []
  for (const child of node.children) {
    if (typeof child === 'string' || child.tag !== 'li') continue
    if (ordered && child.attrs.value) number = parseInt(child.attrs.value, 10) || number
    const checkbox = child.children.find((c): c is Node => typeof c !== 'string' && c.tag === 'input' && c.attrs.type === 'checkbox')
    const marker = checkbox ? `- [${'checked' in checkbox.attrs ? 'x' : ' '}] ` : ordered ? `${number}. ` : '- '
    if (ordered) number++
    lines.push(...renderItem(child, depth, marker, state))
  }
  return lines
}

function renderItem(item: Node, depth: number, marker: string, state: { links: number }): Line[] {
  const indent = '   '.repeat(depth)
  const lines: Line[] = []
  let started = false
  const pushInline = (nodes: (Node | string)[]) => {
    for (const line of splitLines(inline(nodes, state))) {
      if (!started) { lines.push({ md: `${indent}${marker}${line.md}`, plain: line.plain, list: true }); started = true }
      else lines.push({ md: `${indent}   ${line.md}`, plain: line.plain })
    }
  }
  let pending: (Node | string)[] = []
  const flush = () => { if (pending.length) { pushInline(pending); pending = [] } }
  for (const child of item.children) {
    if (typeof child !== 'string' && (child.tag === 'ul' || child.tag === 'ol')) {
      flush()
      if (!started) { lines.push({ md: `${indent}${marker}`.trimEnd(), plain: '', list: true }); started = true }
      lines.push(...renderList(child, depth + 1, state))
    } else if (typeof child !== 'string' && BLOCK.has(child.tag)) {
      flush()
      pushInline(child.children)
    } else {
      pending.push(child)
    }
  }
  flush()
  if (!started) lines.push({ md: `${indent}${marker}`.trimEnd(), plain: '', list: true })
  return lines
}

/** The fragment as Markdown lines (blank line between blocks), or null when it holds a shape this does not convert. */
function render(node: Node): Rendered | null {
  const state = { links: 0 }
  const blocks: Line[][] = []
  let pending: (Node | string)[] = []
  const flush = () => {
    if (!pending.length) return
    const lines = splitLines(inline(pending, state)).map(line => ({ ...line }))
    if (lines.length) blocks.push(lines)
    pending = []
  }
  let unsupported = false
  const walk = (nodes: (Node | string)[]) => {
    for (const child of nodes) {
      if (typeof child === 'string') { pending.push(child); continue }
      if (SKIP.has(child.tag) || child.tag === 'meta' || child.tag === 'link') continue
      if (child.tag === 'table') { unsupported = true; continue }
      if (child.tag === 'ul' || child.tag === 'ol') { flush(); const lines = renderList(child, 0, state); if (lines.length) blocks.push(lines); continue }
      if (child.tag === 'li') { flush(); blocks.push(renderItem(child, 0, '- ', state)); continue }
      if (child.tag === 'hr') { flush(); blocks.push([{ md: '---', plain: '' }]); continue }
      if (/^h[1-6]$/.test(child.tag)) {
        flush()
        const prefix = `${'#'.repeat(Number(child.tag[1]))} `
        const lines = splitLines(inline(child.children, state)).map(line => ({ md: prefix + line.md, plain: line.plain, prefix }))
        if (lines.length) blocks.push(lines)
        continue
      }
      if (child.tag === 'blockquote') {
        flush()
        const before = blocks.length
        walk(child.children)
        flush()
        for (let i = before; i < blocks.length; i++) blocks[i] = blocks[i]!.map(line => ({ ...line, md: `> ${line.md}`, prefix: '> ' }))
        continue
      }
      if (BLOCK.has(child.tag)) { flush(); walk(child.children); flush(); continue }
      // A wrapper some apps put around the whole fragment (`<b id="docs-internal-…">`) holds blocks, not inline text.
      if (child.children.some(c => typeof c !== 'string' && (BLOCK.has(c.tag) || c.tag === 'ul' || c.tag === 'ol' || c.tag === 'li'))) { walk(child.children); continue }
      pending.push(child)
    }
  }
  walk(node.children)
  flush()
  if (unsupported || !state.links || !blocks.length) return null
  const lines: Line[] = []
  blocks.forEach((block, i) => { if (i) lines.push({ md: '', plain: '' }); lines.push(...block) })
  return { lines, links: state.links }
}

const normalize = (line: string) => line.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim()
/** The marker a copying app may write before a list item in the plain flavor. */
const PLAIN_MARKER = /^\s*(?:\d{1,9}[.)]|[-•·▪◦*+–—])\s+/
const PLAIN_CHECKBOX = /^\s*(?:☐|☑|☒|✓|✔|\[[ xX]\])\s+/

function matches(plain: string, lines: Line[]): boolean {
  const plainLines = plain.replace(/\r\n?/g, '\n').split('\n').map(normalize).filter(Boolean)
  const richLines = lines.filter(line => line.md || line.plain)
  if (plainLines.length !== richLines.length) return false
  return richLines.every((line, i) => {
    const candidate = plainLines[i]!
    const rich = normalize(line.plain)
    if (candidate === rich) return true
    // The plain flavor carries the list marker the rich text does not. Only
    // that one marker is skipped: a number or bullet typed as content is in
    // the rich text, so it still has to be there after the skip.
    if (line.list && normalize(candidate.replace(PLAIN_MARKER, '').replace(PLAIN_CHECKBOX, '')) === rich) return true
    if (line.prefix && candidate.startsWith(line.prefix.trim()) && normalize(candidate.slice(line.prefix.trim().length)) === rich) return true
    return false
  })
}

/**
 * The paste as Markdown with its links restored, or null to paste the plain
 * text unchanged (no HTML flavor, no links, or the two flavors disagree).
 */
export function restorePastedLinks(plain: string, html: string | null | undefined): string | null {
  if (!plain || !html || plain.length > 256 * 1024 || html.length > 1024 * 1024) return null
  if (!/<a\s[^>]*href\s*=/i.test(html)) return null
  const rendered = render(parseHtml(html))
  if (!rendered || !matches(plain, rendered.lines)) return null
  const markdown = rendered.lines.map(line => line.md).join('\n').trim()
  if (!markdown || markdown === plain.trim()) return null
  return plain.endsWith('\n') ? `${markdown}\n` : markdown
}

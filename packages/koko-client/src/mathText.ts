/** A piece of a Markdown document: prose to draw as Markdown, or a display formula to typeset. */
export type MathSegment =
  | { kind: 'markdown'; text: string }
  /** `tex` is the formula; `source` is what the reader wrote (delimiters kept for `$$` / `\[...\]`, the body for a fence, a bare environment whole), which the source view shows and Copy reads. */
  | { kind: 'math'; tex: string; source: string; fence: boolean }

export const DISPLAY_TEX_LIMIT = 8192
export const INLINE_TEX_LIMIT = 1024

const MATH_FENCE_LANGS = new Set(['math', 'latex', 'tex', 'katex'])

/** The fence tag that means math (`math`, `latex`, `tex`, `katex`). */
export function isMathLanguage(language?: string): boolean {
  const first = (language ?? '').trim().split(/\s+/)[0]!.toLowerCase()
  return MATH_FENCE_LANGS.has(first)
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const DISPLAY_DOLLAR_OPEN = /^ {0,3}\$\$(.*)$/
const DISPLAY_BRACKET_OPEN = /^ {0,3}\\\[(.*)$/
const FOOTNOTE_DEFINITION = /^ {0,3}(?:>[ \t]?)* {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?\[\^[^\]\s]+\]:/
const MATH_FENCE_HINT = /(?:`{3,}|~{3,})[ \t]*(?:math|latex|tex|katex)\b/im

/**
 * TeX math environments agents emit bare, with no dollar delimiters: `\begin{aligned}` …
 * `\end{aligned}`, `\begin{cases}` …, `\begin{equation}` …. Only these names typeset;
 * text environments (`itemize`, `tabular`, `document`) stay prose. An environment opens a
 * formula only at the start of a line, the display-block reading `$$` already uses, so an
 * environment mentioned mid-sentence stays prose. Quoted and listed forms lift out of
 * their container like quoted display math does.
 */
const MATH_ENVS = new Set([
  'aligned', 'alignedat', 'gathered', 'cases', 'dcases', 'rcases', 'array', 'subarray',
  'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix',
  'equation', 'equation*', 'align', 'align*', 'alignat', 'alignat*', 'xalignat', 'xalignat*',
  'xxalignat', 'flalign', 'flalign*', 'gather', 'gather*', 'multline', 'multline*',
  'eqnarray', 'eqnarray*', 'dmath', 'dgroup', 'CD',
])
const MATH_ENV_OPEN = /^ {0,3}\\begin\{([A-Za-z]+\*?)\}/
const MATH_ENV_HINT = /\\begin\{(?:aligned|alignedat|gathered|cases|dcases|rcases|array|subarray|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|smallmatrix|equation\*?|align\*?|alignat\*?|xalignat\*?|xxalignat|flalign\*?|gather\*?|multline\*?|eqnarray\*?|dmath|dgroup|CD)\}/

/** A cheap test that comes before any splitting: most Markdown has no math and is left alone. */
export function hasMath(source: string): boolean {
  return source.includes('$') || source.includes('\\[') || source.includes('\\(') || MATH_FENCE_HINT.test(source) || MATH_ENV_HINT.test(source)
}

/**
 * A `\[word\]` body that is a Markdown-escaped bracket label, not a formula: GitHub's generated
 * release notes write `[mobile] fix(x): ...` as `\[mobile\] fix\(x\): ...`. A bare word of three
 * or more characters with no TeX in it is a label; `\[x\]`, `\[x^2\]` and `\[\alpha\]` stay math.
 */
function isEscapedLabel(tex: string): boolean {
  return /^[A-Za-z][A-Za-z0-9-]*[A-Za-z]$/.test(tex) && tex.length >= 3
}

/**
 * The TeX inside a same-line `$$...$$`, trimmed, or null when it is not a formula. Agents write
 * `$$ x^2 $$` with spaces inside the delimiters, as `\[ x \]` already allows, so the spaces alone
 * do not refuse it. The currency guard stays: a body that reads as a price pairing (`$$5 and $$10`,
 * where each `$$` is really one price's `$` beside the next) is prose, as is an empty body.
 */
function displayDollarTex(raw: string): string | null {
  const tex = raw.trim()
  if (!tex) return null
  if (/^\d[\d.,]*\s+(?:and|or|to|for|per|each)\b/i.test(tex)) return null
  return tex
}

/** The closing `$$` on a line at or after `from`, or -1. An escaped `\$$` is TeX, not a delimiter. */
function displayDollarClose(line: string, from: number): number {
  for (let i = line.indexOf('$$', from); i >= 0; i = line.indexOf('$$', i + 1)) {
    if (line[i - 1] !== '\\') return i
  }
  return -1
}

/** The closing `\]` on a line at or after `from`, or -1. Escaped `\\]` does not close. */
function displayBracketClose(line: string, from: number): number {
  for (let i = line.indexOf('\\]', from); i >= 0; i = line.indexOf('\\]', i + 1)) {
    if (line[i - 1] !== '\\') return i
  }
  return -1
}

type NestedBlock =
  | { kind: 'math'; tex: string; source: string; fence: boolean; end: number; tail?: string }
  | { kind: 'prose'; end: number }

const ALERT_HEADER = /^ {0,3}(?:>[ \t]?)+\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i

/**
 * A display formula, bare TeX environment, or fence nested in a blockquote and/or a list
 * item, spanning lines: `> $$` … `> x` … `> $$`, `> \begin{aligned}` … `> \end{aligned}`,
 * `- $$` with indented body lines, `> ```math` … `> ``` `. The formula
 * lifts out of its container exactly as a same-line nested formula already does (`> $$x$$`), so it
 * draws with the one rendered-fence anatomy (Preview/Source, Copy) instead of raw delimiters; prose
 * after the closing delimiter re-enters the container. A non-math nested fence is consumed as prose
 * so dollars inside nested code are never split out. Same-line nested formulas stay with
 * `sameLineDisplay`, and a formula inside a GitHub alert stays with the alert: splitting it out
 * would orphan the `[!NOTE]` header from its callout (the desktop alert path strips the quote and
 * then typesets the body; mobile keeps it literal for now). An unclosed display delimiter
 * (streaming) stays prose until closed, as at the top level.
 */
function nestedBlock(lines: string[], start: number, inAlert: boolean): NestedBlock | null {
  const line = lines[start]!
  const quoted = /^ {0,3}((?:>[ \t]?)*)(.*)$/.exec(line)!
  const depth = (quoted[1]!.match(/>/g) ?? []).length
  let rest = quoted[2]!
  let listIndent = 0
  const item = /^([-*+]|\d{1,9}[.)])([ \t]+)(?:\[[ xX]\][ \t]+)?(.*)$/.exec(rest)
  if (item && item[2]!.length <= 4) {
    listIndent = item[1]!.length + item[2]!.length
    rest = item[3]!
  }
  if (!depth && !listIndent) return null
  if (depth && inAlert) return null
  const strip = (raw: string): string | null => {
    let text = raw
    for (let d = 0; d < depth; d++) {
      const marker = /^ {0,3}>[ \t]?/.exec(text)
      if (!marker) return null
      text = text.slice(marker[0].length)
    }
    if (listIndent) {
      if (!text.trim()) return ''
      // A list body line is indented; an unindented line has left the item.
      if (!/^[ \t]/.test(text)) return null
      let remove = listIndent
      while (remove > 0 && text.startsWith(' ')) { text = text.slice(1); remove-- }
      if (text.startsWith('\t')) text = text.slice(1)
    }
    return text
  }
  const tailLine = (tail: string): string | undefined =>
    tail.trim() ? `${'> '.repeat(depth)}${' '.repeat(listIndent)}${tail.trimStart()}` : undefined

  // A bare TeX environment in the container, same-line or spanning quoted lines. It lifts
  // out whole, as at the top level, so Copy reads the environment as written. Unclosed,
  // empty, or oversized stays prose, like an unclosed display delimiter.
  const envOpen = MATH_ENV_OPEN.exec(rest)
  if (envOpen && MATH_ENVS.has(envOpen[1]!)) {
    const endMark = `\\end{${envOpen[1]!}}`
    const beginAt = rest.indexOf('\\begin')
    const sameLine = rest.indexOf(endMark, envOpen[0].length)
    if (sameLine >= 0) {
      const tex = rest.slice(beginAt, sameLine + endMark.length)
      const inner = rest.slice(envOpen[0].length, sameLine)
      if (!inner.trim() || tex.length > DISPLAY_TEX_LIMIT) return null
      return { kind: 'math', tex, source: tex, fence: false, end: start, tail: tailLine(rest.slice(sameLine + endMark.length)) }
    }
    const body = [rest.slice(beginAt)]
    for (let end = start + 1; end < lines.length; end++) {
      const stripped = strip(lines[end]!)
      if (stripped === null) return null
      const at = stripped.indexOf(endMark)
      if (at >= 0) {
        body.push(stripped.slice(0, at + endMark.length))
        const tex = body.join('\n')
        const inner = tex.slice(envOpen[0].length - beginAt, tex.length - endMark.length)
        if (!inner.trim() || tex.length > DISPLAY_TEX_LIMIT) return null
        return { kind: 'math', tex, source: tex, fence: false, end, tail: tailLine(stripped.slice(at + endMark.length)) }
      }
      body.push(stripped)
      if (body.join('\n').length > DISPLAY_TEX_LIMIT) return null
    }
    return null
  }

  // Up to three spaces of indent still open a block; four is indented code.
  const opener = /^ {0,3}(\$\$|\\\[|`{3,}|~{3,})(.*)$/.exec(rest)
  if (!opener) return null
  const delim = opener[1]!
  if (delim[0] === '`' || delim[0] === '~') {
    if (delim[0] === '`' && opener[2]!.includes('`')) return null
    const body: string[] = []
    let end = start + 1
    let closed = false
    while (end < lines.length) {
      const stripped = strip(lines[end]!)
      if (stripped === null) break
      const fenceEnd = FENCE.exec(stripped)
      if (fenceEnd && fenceEnd[1]![0] === delim[0] && fenceEnd[1]!.length >= delim.length && !fenceEnd[2]!.trim()) {
        closed = true
        break
      }
      body.push(stripped)
      end++
    }
    if (!isMathLanguage(opener[2]!.trim())) return { kind: 'prose', end: closed ? end : end - 1 }
    const tex = body.join('\n')
    // An unclosed math fence still typesets its body at the top level; nested, only when the
    // container runs to the end of the text, so following prose is never swallowed.
    if ((!closed && end < lines.length) || !tex.trim() || tex.length > DISPLAY_TEX_LIMIT) {
      return closed ? { kind: 'prose', end } : null
    }
    return { kind: 'math', tex, source: tex, fence: true, end: closed ? end : end - 1 }
  }

  const isDollar = delim === '$$'
  const findClose = isDollar ? displayDollarClose : displayBracketClose
  // A formula that closes on its opening line is `sameLineDisplay`'s, currency guard included.
  if (findClose(opener[2]!, 0) >= 0) return null
  const body = [opener[2]!]
  for (let end = start + 1; end < lines.length; end++) {
    const stripped = strip(lines[end]!)
    if (stripped === null) return null
    const at = findClose(stripped, 0)
    if (at >= 0) {
      body.push(stripped.slice(0, at))
      const tex = body.join('\n')
      if (!tex.trim() || tex.length > DISPLAY_TEX_LIMIT) return null
      return {
        kind: 'math',
        tex,
        source: `${delim}${tex}${isDollar ? '$$' : '\\]'}`,
        fence: false,
        end,
        tail: tailLine(stripped.slice(at + 2)),
      }
    }
    body.push(stripped)
    if (body.join('\n').length > DISPLAY_TEX_LIMIT) return null
  }
  return null
}

/**
 * The container a line sits in, as the prefix prose after a same-line formula re-enters with:
 * `> ` per quote depth, then list continuation indent. Null when the line is in no container.
 * `markerOnly` says the text before the formula is nothing but that container (`> `, `- [ ] `),
 * so no empty quote or bullet row is left behind when the formula lifts out.
 */
function containerOf(before: string): { prefix: string; markerOnly: boolean } | null {
  const quoted = /^ {0,3}((?:>[ \t]?)*)(.*)$/.exec(before)!
  const depth = (quoted[1]!.match(/>/g) ?? []).length
  const rest = quoted[2]!
  const item = /^([-*+]|\d{1,9}[.)])([ \t]+)(?:\[[ xX]\][ \t]+)?(.*)$/.exec(rest)
  const listIndent = item && item[2]!.length <= 4 ? item[1]!.length + item[2]!.length : 0
  if (!depth && !listIndent) return null
  const inner = listIndent ? item![3]! : rest
  return {
    prefix: `${'> '.repeat(depth)}${' '.repeat(listIndent)}`,
    markerOnly: !inner.trim(),
  }
}

/**
 * `source` cut at its display formulas: `$$...$$` and `\[...\]` blocks (opened at the start of a
 * line, possibly spanning lines), same-line `$$...$$` / `\[...\]` inside a paragraph, math fences
 * (`math`, `latex`, `tex`, `katex`), bare TeX math environments opened at the start of a line, and
 * any of those nested in a blockquote or list item across
 * lines. Math inside another fence stays in Markdown, where its own block draws it. An unclosed
 * delimiter (streaming) stays prose until closed.
 */
export function splitMath(source: string): MathSegment[] {
  if (!hasMath(source)) return [{ kind: 'markdown', text: source }]
  const lines = source.split('\n').map(s => (s.endsWith('\r') ? s.slice(0, -1) : s))
  const segments: MathSegment[] = []
  let prose: string[] = []
  const flush = () => {
    const text = prose.join('\n')
    if (text) segments.push({ kind: 'markdown', text })
    prose = []
  }
  const pushMath = (tex: string, written: string, fence: boolean) => {
    flush()
    segments.push({ kind: 'math', tex, source: written, fence })
  }

  let inAlert = false
  let indentedCode = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (ALERT_HEADER.test(line)) inAlert = true
    else if (!/^ {0,3}>/.test(line)) inAlert = false
    // Indented code is code, not a formula: the same reading inline math already uses, so a
    // display delimiter written inside a code block stays literal. An indented line right
    // after paragraph text is a continuation, not code, and still typesets.
    const prevBlank = i === 0 || !lines[i - 1]!.trim()
    if (/^(?: {4}|\t)/.test(line) && (prevBlank || indentedCode)) {
      indentedCode = true
      prose.push(line)
      continue
    }
    indentedCode = false
    const fence = FENCE.exec(line)
    if (fence && !(fence[1]![0] === '`' && fence[2]!.includes('`'))) {
      const marker = fence[1]!
      const lang = fence[2]!.trim()
      let close = i + 1
      while (close < lines.length) {
        const end = FENCE.exec(lines[close]!)
        if (end && end[1]![0] === marker[0] && end[1]!.length >= marker.length && !end[2]!.trim()) break
        close++
      }
      if (!isMathLanguage(lang)) {
        prose.push(...lines.slice(i, Math.min(close + 1, lines.length)))
        i = close
        continue
      }
      const tex = lines.slice(i + 1, close).join('\n')
      if (!tex.trim() || tex.length > DISPLAY_TEX_LIMIT) {
        prose.push(...lines.slice(i, Math.min(close + 1, lines.length)))
      } else {
        pushMath(tex, tex, true)
      }
      i = close
      continue
    }

    const envOpen = MATH_ENV_OPEN.exec(line)
    if (envOpen && MATH_ENVS.has(envOpen[1]!)) {
      const endMark = `\\end{${envOpen[1]!}}`
      const start = line.indexOf('\\begin')
      const sameLine = line.indexOf(endMark, envOpen[0].length)
      if (sameLine >= 0) {
        const tex = line.slice(start, sameLine + endMark.length)
        const inner = line.slice(envOpen[0].length, sameLine)
        if (inner.trim() && tex.length <= DISPLAY_TEX_LIMIT) {
          pushMath(tex, tex, false)
          const after = line.slice(sameLine + endMark.length)
          if (after.trim()) lines.splice(i + 1, 0, after)
          continue
        }
      } else {
        const body = [line.slice(start)]
        let close = i + 1
        let tex: string | null = null
        let tail = ''
        while (close < lines.length) {
          const curLine = lines[close]!
          const at = curLine.indexOf(endMark)
          if (at >= 0) {
            body.push(curLine.slice(0, at + endMark.length))
            tail = curLine.slice(at + endMark.length)
            tex = body.join('\n')
            break
          }
          body.push(curLine)
          if (body.join('\n').length > DISPLAY_TEX_LIMIT) break
          close++
        }
        const inner = tex?.slice(envOpen[0].length - start, tex.length - endMark.length)
        if (tex !== null && inner?.trim() && tex.length <= DISPLAY_TEX_LIMIT) {
          pushMath(tex, tex, false)
          if (tail.trim()) lines.splice(close + 1, 0, tail)
          i = close
          continue
        }
      }
      // Unclosed, empty, or oversized: prose, like an unclosed display delimiter.
    }

    const openDollar = DISPLAY_DOLLAR_OPEN.exec(line)
    const openBracket = openDollar ? null : DISPLAY_BRACKET_OPEN.exec(line)
    if (openDollar || openBracket) {
      const isDollar = !!openDollar
      const rest = (openDollar ?? openBracket)![1]!
      const findClose = isDollar ? displayDollarClose : displayBracketClose
      const openDelim = isDollar ? '$$' : '\\['
      const closeDelim = isDollar ? '$$' : '\\]'
      const sameLine = findClose(rest, 0)
      if (sameLine >= 0) {
        const raw = rest.slice(0, sameLine)
        const tex = isDollar ? displayDollarTex(raw) : raw
        const afterClose = rest[sameLine + 2]
        const badBoundary = isDollar
          ? tex === null || (afterClose !== undefined && /[0-9A-Za-z]/.test(afterClose))
          : isEscapedLabel(raw)
        if (tex !== null && tex.trim() && !badBoundary && raw.length <= DISPLAY_TEX_LIMIT) {
          pushMath(tex, `${openDelim}${raw}${closeDelim}`, false)
          const after = rest.slice(sameLine + 2)
          if (after.trim()) lines.splice(i + 1, 0, after)
          continue
        }
      } else {
        const body = [rest]
        let close = i + 1
        let tex: string | null = null
        let tail = ''
        while (close < lines.length) {
          const curLine = lines[close]!
          const at = findClose(curLine, 0)
          if (at >= 0) {
            body.push(curLine.slice(0, at))
            tail = curLine.slice(at + 2)
            tex = body.join('\n')
            break
          }
          body.push(curLine)
          if (body.join('\n').length > DISPLAY_TEX_LIMIT) break
          close++
        }
        if (tex !== null && tex.trim() && tex.length <= DISPLAY_TEX_LIMIT) {
          pushMath(tex, `${openDelim}${tex}${closeDelim}`, false)
          if (tail.trim()) lines.splice(close + 1, 0, tail)
          i = close
          continue
        }
      }
    }

    const nested = nestedBlock(lines, i, inAlert)
    if (nested) {
      if (nested.kind === 'prose') {
        prose.push(...lines.slice(i, nested.end + 1))
      } else {
        pushMath(nested.tex, nested.source, nested.fence)
        if (nested.tail) lines.splice(nested.end + 1, 0, nested.tail)
      }
      i = nested.end
      continue
    }

    // A footnote definition whose text starts with inline `$$…$$` (or `\[…\]`) stays a footnote:
    // splitting the formula out would orphan the definition marker from its body.
    if (FOOTNOTE_DEFINITION.test(line)) { prose.push(line); continue }
    // Indented code inside a quote or list item is code, not a same-line formula.
    if (/^ {0,3}(?:(?:>[ \t]?)*>(?: {5,}|\t)|(?:[-*+]|\d{1,9}[.)])[ \t]{5,})(?:\$\$|\\\[)/.test(line)) { prose.push(line); continue }
    // A same-line formula inside a GitHub alert stays with the alert, like the multiline form:
    // splitting it out would orphan the `[!NOTE]` header. The alert body, quote stripped, is
    // split again by the callout renderer, so the formula still typesets inside the callout.
    if (inAlert && /^ {0,3}>/.test(line)) { prose.push(line); continue }
    const inline = sameLineDisplay(line)
    if (inline) {
      const container = containerOf(inline.before)
      if (inline.before.trim() && !container?.markerOnly) prose.push(inline.before)
      pushMath(inline.tex, inline.source, false)
      if (inline.after.trim()) {
        lines.splice(i + 1, 0, container ? `${container.prefix}${inline.after.trimStart()}` : inline.after)
      }
      continue
    }
    prose.push(line)
  }
  flush()
  return segments.length ? segments : [{ kind: 'markdown', text: source }]
}

function sameLineDisplay(line: string): { before: string; tex: string; source: string; after: string } | null {
  let pos = 0
  while (pos < line.length) {
    const dollarAt = line.indexOf('$$', pos)
    const bracketAt = line.indexOf('\\[', pos)
    let at = -1
    let kind: 'dollar' | 'bracket' = 'dollar'
    if (dollarAt >= 0 && (bracketAt < 0 || dollarAt <= bracketAt)) {
      at = dollarAt
      kind = 'dollar'
    } else if (bracketAt >= 0) {
      at = bracketAt
      kind = 'bracket'
    } else {
      return null
    }
    if (line[at - 1] === '\\' || (line[at - 1] !== undefined && !/[\s(]/.test(line[at - 1]!))) {
      pos = at + 2
      continue
    }
    const close = kind === 'dollar' ? displayDollarClose(line, at + 2) : displayBracketClose(line, at + 2)
    if (close < 0) {
      pos = at + 2
      continue
    }
    const raw = line.slice(at + 2, close)
    const tex = kind === 'dollar' ? displayDollarTex(raw) : raw
    if (tex === null || !tex.trim() || raw.length > DISPLAY_TEX_LIMIT || (kind === 'bracket' && isEscapedLabel(raw))) {
      pos = at + 2
      continue
    }
    const after = line[close + 2]
    if (kind === 'dollar' && after !== undefined && /[0-9A-Za-z]/.test(after)) {
      pos = close + 2
      continue
    }
    const source = kind === 'dollar' ? `$$${raw}$$` : `\\[${raw}\\]`
    return { before: line.slice(0, at), tex, source, after: line.slice(close + 2) }
  }
  return null
}

const UNICODE_COMMANDS: Record<string, string> = {
  // Lowercase Greek
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  // Uppercase Greek
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Operators & arithmetic
  times: '×', div: '÷', cdot: '·', pm: '±', mp: '∓', ast: '∗', star: '⋆',
  circ: '∘', bullet: '•', oplus: '⊕', otimes: '⊗', odot: '⊙', ominus: '⊖',
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  nabla: '∇', partial: '∂', infty: '∞', aleph: 'ℵ', hbar: 'ℏ', ell: 'ℓ',
  prime: '′', deg: '°', angle: '∠', triangle: '△', square: '□', Box: '□',
  blacksquare: '■', Diamond: '◇', diamond: '⋄', checkmark: '✓',
  imath: 'ı', jmath: 'ȷ', Re: 'ℜ', Im: 'ℑ', wp: '℘',
  bigcup: '⋃', bigcap: '⋂', bigvee: '⋁', bigwedge: '⋀', bigoplus: '⨁',
  bigotimes: '⨂', bigodot: '⨀', biguplus: '⨄', bigsqcup: '⨆',
  // Logic & sets
  forall: '∀', exists: '∃', nexists: '∄', in: '∈', notin: '∉', ni: '∋',
  subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', nsubset: '⊄',
  subsetneq: '⊊', supsetneq: '⊋', nsubseteq: '⊈', nsupseteq: '⊉',
  cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅',
  land: '∧', wedge: '∧', lor: '∨', vee: '∨', lnot: '¬', neg: '¬', top: '⊤', bot: '⊥',
  vdash: '⊢', vDash: '⊨', dashv: '⊣', models: '⊨',
  // Relations
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', cong: '≅', sim: '∼', simeq: '≃', propto: '∝', asymp: '≍',
  leqslant: '≤', geqslant: '≥',
  ll: '≪', gg: '≫', prec: '≺', succ: '≻', preceq: '⪯', succeq: '⪰',
  perp: '⊥', parallel: '∥', mid: '∣',
  // Arrows
  to: '→', rightarrow: '→', leftarrow: '←', gets: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', implies: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔',
  mapsto: '↦', uparrow: '↑', downarrow: '↓', Uparrow: '⇑', Downarrow: '⇓',
  longrightarrow: '⟶', longleftarrow: '⟵', longleftrightarrow: '⟷',
  Longrightarrow: '⟹', Longleftarrow: '⟸', Longleftrightarrow: '⟺',
  nearrow: '↗', searrow: '↘', swarrow: '↙', nwarrow: '↖',
  hookrightarrow: '↪', hookleftarrow: '↩', twoheadrightarrow: '↠',
  rightleftharpoons: '⇌', leadsto: '⇝',
  // Dots & spacing
  cdots: '⋯', ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
  quad: ' ', qquad: '  ', ',': ' ', ';': ' ', ':': ' ', '!': '',
  thinspace: ' ', medspace: ' ', thickspace: ' ', enspace: ' ',
  langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
  Vert: '‖', '|': '‖', bmod: 'mod', mod: 'mod',
}

/** Combining marks for TeX accents, applied to the accented character. */
const ACCENTS: Record<string, string> = {
  hat: '̂', widehat: '̂', check: '̌', breve: '̆', acute: '́', grave: '̀',
  tilde: '̃', widetilde: '̃', bar: '̄', overline: '̅', underline: '̲',
  vec: '⃗', dot: '̇', ddot: '̈', mathring: '̊',
  overrightarrow: '⃗', overleftarrow: '⃖', overleftrightarrow: '⃡',
  cancel: '̸', bcancel: '̸', xcancel: '̸',
}

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ', j: 'ʲ', k: 'ᵏ', l: 'ˡ',
  m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
  '*': '*', T: 'ᵀ',
}

const SUBSCRIPTS: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
}

const BLACKBOARD: Record<string, string> = {
  R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', E: '𝔼', H: 'ℍ', F: '𝔽',
}

/**
 * Fraktur and script letters with a letterlike form the text fonts carry (ℜ, ℒ).
 * The rest of those alphabets lives in the math alphanumeric block, which the
 * code face has no glyphs for, so those letters read plain instead of as tofu.
 */
const FONT_FORMS: Record<string, Record<string, string>> = {
  fraktur: { C: 'ℭ', H: 'ℌ', I: 'ℑ', R: 'ℜ', Z: 'ℨ' },
  script: { B: 'ℬ', E: 'ℰ', F: 'ℱ', H: 'ℋ', I: 'ℐ', L: 'ℒ', M: 'ℳ', R: 'ℛ', e: 'ℯ', g: 'ℊ', o: 'ℴ' },
}

/** `\mathfrak{g}` and `\mathscr{L}` keep their letter, in its letterlike form where one renders. */
function mapFont(inner: string, kind: 'fraktur' | 'script'): string {
  return [...inner].map(c => FONT_FORMS[kind]![c] ?? c).join('')
}

/** Arrows that carry a label over (and optionally under) the shaft: `\xrightarrow{f}`. */
const LABELLED_ARROWS: Record<string, string> = {
  xrightarrow: '→', xleftarrow: '←', xleftrightarrow: '↔',
  xRightarrow: '⇒', xLeftarrow: '⇐', xLeftrightarrow: '⇔',
  xmapsto: '↦', xhookrightarrow: '↪', xtwoheadrightarrow: '↠',
}

const VULGAR_FRACTIONS: Record<string, string> = {
  '1/2': '½', '1/3': '⅓', '2/3': '⅔', '1/4': '¼', '3/4': '¾', '1/5': '⅕', '1/6': '⅙', '1/8': '⅛',
}

function mapScript(text: string, table: Record<string, string>, marker: '^' | '_'): string {
  let mapped = ''
  for (const ch of text) {
    const u = table[ch]
    if (!u) return text.length === 1 ? `${marker}${text}` : `${marker}(${text})`
    mapped += u
  }
  return mapped
}

function readBalancedArg(input: string, from: number): { value: string; next: number } {
  let i = from
  while (i < input.length && input[i] === ' ') i++
  if (i >= input.length) return { value: '', next: i }
  if (input[i] === '{') {
    let depth = 0
    const start = i + 1
    while (i < input.length) {
      if (input[i] === '\\') { i += 2; continue }
      if (input[i] === '{') depth++
      else if (input[i] === '}') {
        depth--
        if (depth === 0) return { value: input.slice(start, i), next: i + 1 }
      }
      i++
    }
    return { value: input.slice(start), next: input.length }
  }
  if (input[i] === '\\') {
    let end = i + 1
    while (end < input.length && /[A-Za-z]/.test(input[end]!)) end++
    if (end === i + 1 && end < input.length) end++
    return { value: input.slice(i, end), next: end }
  }
  return { value: input[i]!, next: i + 1 }
}

/** Fences an inline environment keeps, by name: a matrix keeps its brackets, cases keep their brace. */
const ENV_FENCES: Record<string, readonly [string, string]> = {
  pmatrix: ['(', ')'], bmatrix: ['[', ']'], Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'], Vmatrix: ['‖', '‖'], cases: ['{', ''], dcases: ['{', ''], rcases: ['', '}'],
}

/** One environment body as inline rows: `\\` ends a row, `&` ends a cell, alignment cells join plainly. */
function envToUnicode(env: string, body: string, depth: number): string {
  const rows = body
    .split(/\\\\(?:\[[^\]]*\])?/)
    .map(row => row.split(/(?<!\\)&/).map(cell => texToUnicode(cell, depth + 1)).filter(Boolean))
    .filter(cells => cells.length)
  const matrix = /matrix$/.test(env) || env === 'array' || env === 'subarray' || env.endsWith('cases')
  const text = rows.map(cells => cells.join(matrix ? ', ' : ' ')).join('; ')
  const fence = ENV_FENCES[env]
  return fence ? `${fence[0]}${text}${fence[1]}` : text
}

/** Convert inline TeX/LaTeX markup into crisp Unicode typography via a single linear pass. */
export function texToUnicode(tex: string, depth = 0): string {
  const input = tex.trim()
  if (!input || depth > 8) return input
  let out = ''
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    if (ch === '\\') {
      if (i + 1 >= input.length) { i++; continue }
      const next = input[i + 1]!
      if (!/[A-Za-z]/.test(next)) {
        out += UNICODE_COMMANDS[next] ?? next
        i += 2
        continue
      }
      let end = i + 1
      while (end < input.length && /[A-Za-z]/.test(input[end]!)) end++
      const cmd = input.slice(i + 1, end)
      i = end
      if (cmd === 'displaystyle' || cmd === 'textstyle' || cmd === 'scriptstyle' || cmd === 'scriptscriptstyle' || cmd === 'limits' || cmd === 'nolimits') continue
      // An environment inside an inline formula (`$\begin{pmatrix}…$`) reads as its rows;
      // without this the name glues to the body (`beginpmatrix a & b`). Unknown names stay
      // literal, and an unclosed environment keeps the plain reading while it streams.
      if (cmd === 'begin') {
        const name = readBalancedArg(input, i)
        const env = name.value.trim()
        if (MATH_ENVS.has(env)) {
          let bodyStart = name.next
          // Column specs and placement hints are layout, not content: `\begin{array}{cc}`, `\begin{aligned}[t]`.
          if ((env === 'array' || env === 'subarray') && input[bodyStart] === '{') bodyStart = readBalancedArg(input, bodyStart).next
          else if (input[bodyStart] === '[') {
            const close = input.indexOf(']', bodyStart + 1)
            if (close > bodyStart) bodyStart = close + 1
          }
          const endMark = `\\end{${env}}`
          let scan = bodyStart
          let nested = 1
          let bodyEnd = -1
          while (scan < input.length) {
            const openAt = input.indexOf(`\\begin{${env}}`, scan)
            const closeAt = input.indexOf(endMark, scan)
            if (closeAt < 0) break
            if (openAt >= 0 && openAt < closeAt) { nested++; scan = openAt + env.length + 8; continue }
            nested--
            if (!nested) { bodyEnd = closeAt; break }
            scan = closeAt + endMark.length
          }
          if (bodyEnd >= 0) {
            out += envToUnicode(env, input.slice(bodyStart, bodyEnd), depth)
            i = bodyEnd + endMark.length
            continue
          }
        }
        out += cmd
        continue
      }
      if (cmd === 'underbrace' || cmd === 'overbrace') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        const inner = texToUnicode(arg.value, depth + 1)
        out += /[+\-\s/]/.test(inner) ? `(${inner})` : inner
        continue
      }
      if (cmd === 'left' || cmd === 'right' || cmd === 'big' || cmd === 'Big' || cmd === 'bigl' || cmd === 'bigr') {
        while (i < input.length && input[i] === ' ') i++
        if (input[i] === '.') i++
        continue
      }
      if (cmd === 'frac' || cmd === 'tfrac' || cmd === 'dfrac' || cmd === 'cfrac') {
        const num = readBalancedArg(input, i)
        const den = readBalancedArg(input, num.next)
        i = den.next
        const nStr = texToUnicode(num.value, depth + 1)
        const dStr = texToUnicode(den.value, depth + 1)
        const vulgar = VULGAR_FRACTIONS[`${nStr}/${dStr}`]
        if (vulgar) { out += vulgar; continue }
        const wrap = (s: string) => (/[+\-\s/]/.test(s) ? `(${s})` : s)
        out += `${wrap(nStr)}/${wrap(dStr)}`
        continue
      }
      if (cmd === 'sqrt') {
        let rootPrefix = '√'
        while (i < input.length && input[i] === ' ') i++
        if (input[i] === '[') {
          const close = input.indexOf(']', i + 1)
          if (close > i) {
            const idx = input.slice(i + 1, close).trim()
            if (idx === '3') rootPrefix = '∛'
            else if (idx === '4') rootPrefix = '∜'
            i = close + 1
          }
        }
        const arg = readBalancedArg(input, i)
        i = arg.next
        const inner = texToUnicode(arg.value, depth + 1)
        out += inner.length <= 1 ? `${rootPrefix}${inner}` : `${rootPrefix}(${inner})`
        continue
      }
      if (cmd === 'mathbb' || cmd === 'mathfrak' || cmd === 'mathcal' || cmd === 'mathscr') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        const inner = texToUnicode(arg.value, depth + 1)
        out += cmd === 'mathbb'
          ? [...inner].map(c => BLACKBOARD[c] ?? c).join('')
          : mapFont(inner, cmd === 'mathfrak' ? 'fraktur' : 'script')
        continue
      }
      if (cmd === 'text' || cmd === 'mathrm' || cmd === 'mathbf' || cmd === 'mathit' || cmd === 'mathsf' || cmd === 'operatorname' || cmd === 'boldsymbol' || cmd === 'bm' || cmd === 'pmb') {
        // `\operatorname*{arg max}` keeps its limits under the name; the star is not text.
        if (cmd === 'operatorname' && input[i] === '*') i++
        const arg = readBalancedArg(input, i)
        i = arg.next
        out += cmd === 'text' ? arg.value : texToUnicode(arg.value, depth + 1)
        continue
      }
      // Commands that take an argument: without this they mangle into the
      // command word glued to its argument (`hatx`, `binomnk`, `colorred`).
      const accent = ACCENTS[cmd]
      if (accent !== undefined) {
        const arg = readBalancedArg(input, i)
        i = arg.next
        const inner = texToUnicode(arg.value, depth + 1)
        // A line over or under the whole argument marks every character; a
        // point accent marks its one character, or the first of several.
        out += cmd === 'overline' || cmd === 'underline' || cmd === 'cancel' || cmd === 'bcancel' || cmd === 'xcancel' || cmd === 'overrightarrow' || cmd === 'overleftarrow' || cmd === 'overleftrightarrow'
          ? [...inner].map(c => (c === ' ' ? c : c + accent)).join('')
          : inner ? inner[0]! + accent + inner.slice(1) : inner
        continue
      }
      if (cmd === 'binom' || cmd === 'dbinom' || cmd === 'tbinom') {
        const top = readBalancedArg(input, i)
        const bottom = readBalancedArg(input, top.next)
        i = bottom.next
        out += `(${texToUnicode(top.value, depth + 1)} choose ${texToUnicode(bottom.value, depth + 1)})`
        continue
      }
      if (cmd === 'overset' || cmd === 'underset' || cmd === 'stackrel') {
        const script = readBalancedArg(input, i)
        const base = readBalancedArg(input, script.next)
        i = base.next
        const mark = texToUnicode(script.value, depth + 1)
        const mapped = mapScript(mark, cmd === 'underset' ? SUBSCRIPTS : SUPERSCRIPTS, cmd === 'underset' ? '_' : '^')
        out += `${texToUnicode(base.value, depth + 1)}${mapped.startsWith('^') || mapped.startsWith('_') ? `(${mark})` : mapped}`
        continue
      }
      const labelledArrow = LABELLED_ARROWS[cmd]
      if (labelledArrow !== undefined) {
        let below = ''
        while (i < input.length && input[i] === ' ') i++
        if (input[i] === '[') {
          const close = input.indexOf(']', i + 1)
          if (close > i) {
            below = texToUnicode(input.slice(i + 1, close), depth + 1)
            i = close + 1
          }
        }
        const arg = readBalancedArg(input, i)
        i = arg.next
        const above = texToUnicode(arg.value, depth + 1)
        const script = (mark: string, table: Record<string, string>, marker: '^' | '_') => {
          if (!mark) return ''
          const mapped = mapScript(mark, table, marker)
          return mapped.startsWith(marker) ? `(${mark})` : mapped
        }
        out += `${labelledArrow}${script(above, SUPERSCRIPTS, '^')}${script(below, SUBSCRIPTS, '_')}`
        continue
      }
      if (cmd === 'substack') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        out += arg.value.split('\\\\').map(row => texToUnicode(row, depth + 1)).filter(Boolean).join('; ')
        continue
      }
      if (cmd === 'phantom' || cmd === 'hphantom' || cmd === 'vphantom') {
        // Invisible spacing: the argument holds the space, it is not read.
        i = readBalancedArg(input, i).next
        continue
      }
      if (cmd === 'pmod') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        out += `(mod ${texToUnicode(arg.value, depth + 1)})`
        continue
      }
      if (cmd === 'boxed' || cmd === 'fbox' || cmd === 'framebox') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        out += `[${texToUnicode(arg.value, depth + 1)}]`
        continue
      }
      if (cmd === 'color' || cmd === 'hspace' || cmd === 'vspace' || cmd === 'kern') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        if (cmd === 'hspace') out += ' '
        continue
      }
      if (cmd === 'textcolor' || cmd === 'colorbox') {
        const color = readBalancedArg(input, i)
        const arg = readBalancedArg(input, color.next)
        i = arg.next
        out += texToUnicode(arg.value, depth + 1)
        continue
      }
      if (cmd === 'not') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        const inner = texToUnicode(arg.value, depth + 1)
        out += inner ? [...inner].map(c => c + '̸').join('') : ''
        continue
      }
      if (UNICODE_COMMANDS[cmd] !== undefined) {
        out += UNICODE_COMMANDS[cmd]
        // Leave input[i] untouched so spacing in prose/operators (`\alpha + \beta`) is preserved and collapsed normally.
        continue
      }
      out += cmd
      continue
    }
    if (ch === '^' || ch === '_') {
      const arg = readBalancedArg(input, i + 1)
      i = arg.next
      const inner = texToUnicode(arg.value, depth + 1)
      if (!inner) continue
      out += mapScript(inner, ch === '^' ? SUPERSCRIPTS : SUBSCRIPTS, ch)
      continue
    }
    if (ch === '{' || ch === '}') {
      i++
      continue
    }
    if (/\s/.test(ch)) {
      if (!out.endsWith(' ')) out += ' '
      i++
      continue
    }
    out += ch
    i++
  }
  return out.replace(/\s+/g, ' ').trim()
}

function wrapCodeSpan(content: string): string {
  const ticks = content.includes('`') ? '``' : '`'
  const pad = content.startsWith('`') || content.endsWith('`') ? ' ' : ''
  return `${ticks}${pad}${content}${pad}${ticks}`
}

/**
 * Inline `$...$`, GitLab `` $`...`$ ``, and LaTeX `\(...\)` formulas rewritten as Unicode typography
 * inside inline code spans (`x² + y²`, `α/β`, etc.). Currency guards, escaped delimiters, code spans,
 * fenced code, indented code, link URLs, and unclosed streaming delimiters stay literal.
 */
export function rewriteInlineMath(text: string): string {
  if (!text.includes('$') && !text.includes('\\(')) return text
  const lines = text.split('\n')
  const out: string[] = []
  let fence = ''
  let indentedCode = false
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    const hasCr = rawLine.endsWith('\r')
    const line = hasCr ? rawLine.slice(0, -1) : rawLine
    const marker = FENCE.exec(line)
    if (fence) {
      out.push(rawLine)
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = ''
      continue
    }
    if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      fence = marker[1]!
      indentedCode = false
      out.push(rawLine)
      continue
    }
    const prevBlank = i === 0 || !lines[i - 1]!.trim()
    if (/^(?: {4}|\t)/.test(line) && (prevBlank || indentedCode)) {
      indentedCode = true
      out.push(rawLine)
      continue
    }
    indentedCode = false
    out.push(rewriteLine(line) + (hasCr ? '\r' : ''))
  }
  return out.join('\n')
}

type InlinePiece =
  | { kind: 'text'; start: number; end: number }
  | { kind: 'formula'; start: number; end: number; tex: string }

/** One reading of a line: plain runs and the inline formulas found in it, by source range. */
function scanLine(line: string): InlinePiece[] {
  const pieces: InlinePiece[] = []
  let textStart = 0
  const flushText = (end: number) => {
    if (end > textStart) pieces.push({ kind: 'text', start: textStart, end })
  }
  const pushFormula = (start: number, end: number, tex: string) => {
    flushText(start)
    pieces.push({ kind: 'formula', start, end, tex })
    textStart = end
  }
  let i = 0
  while (i < line.length) {
    const ch = line[i]!
    if (ch === '\\' && (line[i + 1] === '$' || line[i + 1] === '`')) {
      i += 2
      continue
    }
    // Escaped `\\(` is literal `\` + `(`, not LaTeX inline math.
    if (ch === '\\' && line[i + 1] === '\\' && line[i + 2] === '(') {
      i += 3
      continue
    }
    if (ch === '\\' && line[i + 1] === '(') {
      const close = line.indexOf('\\)', i + 2)
      if (close > i + 2 && close - (i + 2) <= INLINE_TEX_LIMIT) {
        const inner = line.slice(i + 2, close)
        if (inner.trim() && !inner.includes('\n') && !isEscapedLabel(inner)) {
          pushFormula(i, close + 2, inner)
          i = close + 2
          continue
        }
      }
      i += 2
      continue
    }
    if (ch === '`') {
      let run = 0
      while (line[i + run] === '`') run++
      const close = codeSpanClose(line, i + run, run)
      i = close < 0 ? i + run : close + run
      continue
    }
    if (ch === ']' && line[i + 1] === '(') {
      const end = line.indexOf(')', i + 2)
      i = end < 0 ? line.length : end + 1
      continue
    }
    if (ch === '$' && line[i + 1] === '`') {
      const close = line.indexOf('`$', i + 2)
      if (close > i + 2 && close - (i + 2) <= INLINE_TEX_LIMIT) {
        const inner = line.slice(i + 2, close)
        if (inner.trim()) {
          pushFormula(i, close + 2, inner)
          i = close + 2
          continue
        }
      }
    }
    if (ch === '$' && line[i + 1] === '$') {
      i += 2
      continue
    }
    if (ch === '$' && opensInline(line, i)) {
      const close = inlineClose(line, i + 1)
      if (close > 0) {
        pushFormula(i, close + 1, line.slice(i + 1, close))
        i = close + 1
        continue
      }
    }
    i++
  }
  flushText(line.length)
  return pieces
}

/** A reading drawn back out: text from the original line, formulas as Unicode code spans. */
function drawLine(line: string, pieces: InlinePiece[]): string {
  return pieces
    .map(piece => (piece.kind === 'text' ? line.slice(piece.start, piece.end) : wrapCodeSpan(texToUnicode(piece.tex) || piece.tex)))
    .join('')
}

/** Wrapping markers a formula may sit inside: parentheses and brackets, emphasis, strikethrough. */
const WRAPPERS: readonly (readonly [string, string])[] = [
  ['**', '**'],
  ['__', '__'],
  ['~~', '~~'],
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['*', '*'],
  ['_', '_'],
]

interface WrappedFormula {
  /** The opening `$` and the closing `$`, by index. */
  open: number
  close: number
  /** The wrapping markers' ranges, set aside (blanked) for the re-read. */
  marks: { start: number; end: number }[]
}

/** Every `$...$` on the line that sits directly inside wrapping markers, as in `($x$)` or `**$x$**`. */
function wrappedFormulas(line: string): WrappedFormula[] {
  const found: WrappedFormula[] = []
  for (let i = 0; i < line.length; i++) {
    for (const [openMark, closeMark] of WRAPPERS) {
      if (!line.startsWith(openMark, i)) continue
      const open = i + openMark.length
      if (line[open] !== '$' || line[open + 1] === '$' || line[open + 1] === '`') continue
      if (!opensInline(line, open)) continue
      const close = inlineClose(line, open + 1)
      if (close < 0 || !line.startsWith(closeMark, close + 1)) continue
      found.push({
        open,
        close,
        marks: [
          { start: i, end: open },
          { start: close + 1, end: close + 1 + closeMark.length },
        ],
      })
      break
    }
  }
  return found
}

/**
 * The composer-side guard (#75): a dollar amount or a `$skill` earlier on a line must not pair with
 * the opening marker of a parenthesized or styled formula later on the line (`paid $5, see @a.ts
 * and ($x$)`), swallowing the file and skill chips between them into a false formula. When the
 * first reading closes a formula exactly at such a wrapped opening, re-read the line with the
 * wrapping markers set aside (blanked, so every index still lines up) and keep that reading only
 * when every formula before the false pairing survives it and each wrapped marker then opens a
 * real formula. The markers themselves ride back in from the original text either way.
 */
function rewriteLine(line: string): string {
  const pieces = scanLine(line)
  const formulas = pieces.filter((piece): piece is Extract<InlinePiece, { kind: 'formula' }> => piece.kind === 'formula')
  if (!formulas.length) return line
  const wrapped = wrappedFormulas(line).filter(candidate =>
    formulas.some(formula => formula.end === candidate.open + 1 && formula.start < candidate.open),
  )
  if (!wrapped.length) return drawLine(line, pieces)
  const chars = [...line]
  for (const candidate of wrapped) {
    for (const mark of candidate.marks) {
      for (let i = mark.start; i < mark.end; i++) chars[i] = ' '
    }
  }
  const reread = scanLine(chars.join(''))
  const rereadFormulas = reread.filter(
    (piece): piece is Extract<InlinePiece, { kind: 'formula' }> => piece.kind === 'formula',
  )
  const falseStarts = wrapped.map(candidate =>
    Math.min(...formulas.filter(formula => formula.end === candidate.open + 1).map(formula => formula.start)),
  )
  const earlier = formulas.filter(formula => formula.end <= Math.min(...falseStarts))
  const survives = earlier.every(formula =>
    rereadFormulas.some(other => other.start === formula.start && other.end === formula.end && other.tex === formula.tex),
  )
  const opens = wrapped.every(candidate =>
    rereadFormulas.some(formula => formula.start === candidate.open && formula.end === candidate.close + 1),
  )
  return survives && opens ? drawLine(line, reread) : drawLine(line, pieces)
}

function codeSpanClose(line: string, from: number, run: number): number {
  for (let i = from; i < line.length; i++) {
    if (line[i] !== '`') continue
    let n = 0
    while (line[i + n] === '`') n++
    if (n === run) return i
    i += n - 1
  }
  return -1
}

function opensInline(line: string, at: number): boolean {
  const before = line[at - 1]
  if (before !== undefined && /[0-9A-Za-z$\\]/.test(before)) return false
  const next = line[at + 1]
  return next !== undefined && !/\s/.test(next)
}

function inlineClose(line: string, from: number): number {
  for (let i = from; i < line.length && i - from <= INLINE_TEX_LIMIT; i++) {
    const ch = line[i]!
    if (ch === '`') return -1
    if (ch === '\\') {
      i++
      continue
    }
    if (ch !== '$') continue
    if (line[i + 1] === '$') return -1
    if (/\s/.test(line[i - 1]!)) return -1
    const after = line[i + 1]
    if (after !== undefined && /[0-9]/.test(after)) return -1
    return i > from ? i : -1
  }
  return -1
}

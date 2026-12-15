/** A piece of a Markdown document: prose to draw as Markdown, or a display formula to typeset. */
export type MathSegment =
  | { kind: 'markdown'; text: string }
  /** `tex` is the formula; `source` is what the reader wrote (delimiters kept for `$$` / `\[...\]`, the body for a fence), which the source view shows and Copy reads. */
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

/** A cheap test that comes before any splitting: most Markdown has no math and is left alone. */
export function hasMath(source: string): boolean {
  return source.includes('$') || source.includes('\\[') || source.includes('\\(') || MATH_FENCE_HINT.test(source)
}

/**
 * A `\[word\]` body that is a Markdown-escaped bracket label, not a formula: GitHub's generated
 * release notes write `[mobile] fix(x): ...` as `\[mobile\] fix\(x\): ...`. A bare word of three
 * or more characters with no TeX in it is a label; `\[x\]`, `\[x^2\]` and `\[\alpha\]` stay math.
 */
function isEscapedLabel(tex: string): boolean {
  return /^[A-Za-z][A-Za-z0-9-]*[A-Za-z]$/.test(tex) && tex.length >= 3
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

/**
 * `source` cut at its display formulas: `$$...$$` and `\[...\]` blocks (opened at the start of a
 * line, possibly spanning lines), same-line `$$...$$` / `\[...\]` inside a paragraph, and top-level
 * math fences (`math`, `latex`, `tex`, `katex`). Math inside another fence stays in Markdown, where
 * its own block draws it. An unclosed delimiter (streaming) stays prose until closed.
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

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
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
        const tex = rest.slice(0, sameLine)
        const afterClose = rest[sameLine + 2]
        const badBoundary = isDollar
          ? /^\s|\s$/.test(tex) || (afterClose !== undefined && /[0-9]/.test(afterClose))
          : isEscapedLabel(tex)
        if (tex.trim() && !badBoundary && tex.length <= DISPLAY_TEX_LIMIT) {
          pushMath(tex, `${openDelim}${tex}${closeDelim}`, false)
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

    // A footnote definition whose text starts with inline `$$…$$` (or `\[…\]`) stays a footnote:
    // splitting the formula out would orphan the definition marker from its body.
    if (FOOTNOTE_DEFINITION.test(line)) { prose.push(line); continue }
    const inline = sameLineDisplay(line)
    if (inline) {
      if (inline.before.trim()) prose.push(inline.before)
      pushMath(inline.tex, inline.source, false)
      if (inline.after.trim()) lines.splice(i + 1, 0, inline.after)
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
    const tex = line.slice(at + 2, close)
    if (!tex.trim() || tex.length > DISPLAY_TEX_LIMIT || (kind === 'dollar' ? /^\s|\s$/.test(tex) : isEscapedLabel(tex))) {
      pos = at + 2
      continue
    }
    const after = line[close + 2]
    if (kind === 'dollar' && after !== undefined && /[0-9A-Za-z]/.test(after)) {
      pos = close + 2
      continue
    }
    const source = kind === 'dollar' ? `$$${tex}$$` : `\\[${tex}\\]`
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
  prime: '′', deg: '°', angle: '∠', triangle: '△', square: '□',
  // Logic & sets
  forall: '∀', exists: '∃', nexists: '∄', in: '∈', notin: '∉', ni: '∋',
  subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', nsubset: '⊄',
  cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅',
  land: '∧', wedge: '∧', lor: '∨', vee: '∨', lnot: '¬', neg: '¬', top: '⊤', bot: '⊥',
  vdash: '⊢', vDash: '⊨',
  // Relations
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', cong: '≅', sim: '∼', simeq: '≃', propto: '∝',
  ll: '≪', gg: '≫', prec: '≺', succ: '≻', preceq: '⪯', succeq: '⪰',
  perp: '⊥', parallel: '∥', mid: '∣',
  // Arrows
  to: '→', rightarrow: '→', leftarrow: '←', gets: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', implies: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔',
  mapsto: '↦', uparrow: '↑', downarrow: '↓', Uparrow: '⇑', Downarrow: '⇓',
  // Dots & spacing
  cdots: '⋯', ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
  quad: ' ', qquad: '  ', ',': ' ', ';': ' ', ':': ' ', '!': '',
  langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
  Vert: '‖',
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
      if (cmd === 'left' || cmd === 'right' || cmd === 'big' || cmd === 'Big' || cmd === 'bigl' || cmd === 'bigr') {
        while (i < input.length && input[i] === ' ') i++
        if (input[i] === '.') i++
        continue
      }
      if (cmd === 'frac' || cmd === 'tfrac' || cmd === 'dfrac') {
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
      if (cmd === 'mathbb') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        const inner = texToUnicode(arg.value, depth + 1)
        out += [...inner].map(c => BLACKBOARD[c] ?? c).join('')
        continue
      }
      if (cmd === 'text' || cmd === 'mathrm' || cmd === 'mathbf' || cmd === 'mathit' || cmd === 'mathcal' || cmd === 'mathsf' || cmd === 'operatorname') {
        const arg = readBalancedArg(input, i)
        i = arg.next
        out += cmd === 'text' ? arg.value : texToUnicode(arg.value, depth + 1)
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

function rewriteLine(line: string): string {
  let out = ''
  let i = 0
  while (i < line.length) {
    const ch = line[i]!
    if (ch === '\\' && (line[i + 1] === '$' || line[i + 1] === '`')) {
      out += line.slice(i, i + 2)
      i += 2
      continue
    }
    // Escaped `\\(` is literal `\` + `(`, not LaTeX inline math.
    if (ch === '\\' && line[i + 1] === '\\' && line[i + 2] === '(') {
      out += line.slice(i, i + 3)
      i += 3
      continue
    }
    if (ch === '\\' && line[i + 1] === '(') {
      const close = line.indexOf('\\)', i + 2)
      if (close > i + 2 && close - (i + 2) <= INLINE_TEX_LIMIT) {
        const inner = line.slice(i + 2, close)
        if (inner.trim() && !inner.includes('\n') && !isEscapedLabel(inner)) {
          out += wrapCodeSpan(texToUnicode(inner) || inner)
          i = close + 2
          continue
        }
      }
      out += '\\('
      i += 2
      continue
    }
    if (ch === '`') {
      let run = 0
      while (line[i + run] === '`') run++
      const close = codeSpanClose(line, i + run, run)
      const end = close < 0 ? i + run : close + run
      out += line.slice(i, end)
      i = end
      continue
    }
    if (ch === ']' && line[i + 1] === '(') {
      const end = line.indexOf(')', i + 2)
      const stop = end < 0 ? line.length : end + 1
      out += line.slice(i, stop)
      i = stop
      continue
    }
    if (ch === '$' && line[i + 1] === '`') {
      const close = line.indexOf('`$', i + 2)
      if (close > i + 2 && close - (i + 2) <= INLINE_TEX_LIMIT) {
        const inner = line.slice(i + 2, close)
        if (inner.trim()) {
          out += wrapCodeSpan(texToUnicode(inner) || inner)
          i = close + 2
          continue
        }
      }
    }
    if (ch === '$' && line[i + 1] === '$') {
      out += '$$'
      i += 2
      continue
    }
    if (ch === '$' && opensInline(line, i)) {
      const close = inlineClose(line, i + 1)
      if (close > 0) {
        const raw = line.slice(i + 1, close)
        out += wrapCodeSpan(texToUnicode(raw) || raw)
        i = close + 1
        continue
      }
    }
    out += ch
    i++
  }
  return out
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

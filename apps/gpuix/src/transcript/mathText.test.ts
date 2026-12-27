import { describe, expect, test } from 'bun:test'
import { DISPLAY_TEX_LIMIT, hasMath, isMathLanguage, rewriteInlineMath, splitMath, texToUnicode } from './mathText.ts'

const kinds = (source: string) => splitMath(source).map(segment => segment.kind === 'math' ? `math:${segment.tex}` : `md:${segment.text}`)

describe('isMathLanguage', () => {
  test('math, latex, tex, and katex in any case, with or without more words on the fence line', () => {
    for (const tag of ['math', 'MATH', ' math ', 'math title="x"', 'latex', 'TeX', 'katex']) expect(isMathLanguage(tag)).toBe(true)
    for (const tag of ['', undefined, 'maths']) expect(isMathLanguage(tag)).toBe(false)
  })
})

describe('hasMath', () => {
  test('dollars, LaTeX delimiters, a math fence, or a bare math environment, nothing else', () => {
    expect(hasMath('plain prose')).toBe(false)
    expect(hasMath('costs $5')).toBe(true)
    expect(hasMath('inline \\(x\\)')).toBe(true)
    expect(hasMath('display \\[x\\]')).toBe(true)
    expect(hasMath('```math\nx\n```')).toBe(true)
    expect(hasMath('```latex\nx\n```')).toBe(true)
    expect(hasMath('```python\nx\n```')).toBe(false)
    expect(hasMath('\\begin{aligned}\nx &= y\n\\end{aligned}')).toBe(true)
    expect(hasMath('\\begin{itemize}\n\\item x\n\\end{itemize}')).toBe(false)
  })
})

describe('splitMath display blocks', () => {
  test('a whole-line formula, prose either side kept in order', () => {
    expect(kinds('Before.\n\n$$x^2 + y^2$$\n\nAfter.')).toEqual(['md:Before.\n', 'math:x^2 + y^2', 'md:\nAfter.'])
  })
  test('a multiline block keeps its TeX lines', () => {
    expect(kinds('$$\n\\frac{a}{b}\n$$\n')).toEqual(['math:\n\\frac{a}{b}\n'])
  })
  test('a footnote definition starting with inline double-dollar math stays a footnote, even quoted', () => {
    expect(kinds('Text[^1].\n\n[^1]: $$x$$ note')).toEqual(['md:Text[^1].\n\n[^1]: $$x$$ note'])
    expect(kinds('> Text[^1].\n>\n> [^1]: $$x$$ note')).toEqual(['md:> Text[^1].\n>\n> [^1]: $$x$$ note'])
    expect(kinds('[^1]: \\[x\\] note')).toEqual(['md:[^1]: \\[x\\] note'])
  })
  test('an unclosed block (still streaming) stays prose', () => {
    expect(kinds('The result:\n\n$$x^2 +')).toEqual(['md:The result:\n\n$$x^2 +'])
  })
  test('an empty block is not a formula', () => {
    expect(kinds('$$$$')).toEqual(['md:$$$$'])
    expect(kinds('$$ $$')).toEqual(['md:$$ $$'])
  })
  test('text after the closing delimiter is its own prose, and may carry another formula', () => {
    expect(kinds('$$a$$ and $$b$$')).toEqual(['math:a', 'md: and ', 'math:b'])
  })
  test('a same-line formula inside a paragraph splits it', () => {
    expect(kinds('Result: $$x^2$$ done.')).toEqual(['md:Result: ', 'math:x^2', 'md: done.'])
  })
  test('prices with double dollars stay prose', () => {
    expect(kinds('$$5 and $$10')).toEqual(['md:$$5 and $$10'])
    expect(kinds('$$5 and $$ 10')).toEqual(['md:$$5 and $$ 10'])
    expect(kinds('Result: $$5 and $$10 total.')).toEqual(['md:Result: $$5 and $$10 total.'])
  })
  test('spaces inside the display delimiters still typeset; Copy keeps the source as written', () => {
    expect(kinds('$$ x^2 + y^2 $$')).toEqual(['math:x^2 + y^2'])
    expect(kinds('$$x^2 $$')).toEqual(['math:x^2'])
    expect(kinds('$$ x^2$$')).toEqual(['math:x^2'])
    expect(kinds('Result: $$ x^2 $$ done.')).toEqual(['md:Result: ', 'math:x^2', 'md: done.'])
    expect(kinds('$$ 2 + 2 $$')).toEqual(['math:2 + 2'])
    expect(splitMath('$$ x^2 $$')[0]).toEqual({ kind: 'math', tex: 'x^2', source: '$$ x^2 $$', fence: false })
    expect(kinds('> $$ x^2 $$')).toEqual(['math:x^2'])
    expect(kinds('- see $$ x^2 $$ done')).toEqual(['md:- see ', 'math:x^2', 'md:  done'])
  })
  test('a formula over the size cap stays prose', () => {
    const big = `$$${'x'.repeat(DISPLAY_TEX_LIMIT + 1)}$$`
    expect(splitMath(big)).toEqual([{ kind: 'markdown', text: big }])
  })
})

describe('splitMath fences', () => {
  test('a math fence typesets its body; Copy reads the body', () => {
    expect(splitMath('```math\nx^2\n```')).toEqual([{ kind: 'math', tex: 'x^2', source: 'x^2', fence: true }])
  })
  test('dollars inside another fence stay code', () => {
    const source = '```sh\necho $$x$$\n```'
    expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
  })
  test('a display block inside a fence stays code', () => {
    const source = '````markdown\n$$\nx\n$$\n````'
    expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
  })
  test('an unclosed math fence still carries its body', () => {
    expect(splitMath('```math\nx^2')).toEqual([{ kind: 'math', tex: 'x^2', source: 'x^2', fence: true }])
  })
  test('latex, tex, and katex fences typeset cleanly', () => {
    for (const lang of ['latex', 'tex', 'katex']) {
      expect(splitMath(`\`\`\`${lang}\na + b\n\`\`\``)).toEqual([{ kind: 'math', tex: 'a + b', source: 'a + b', fence: true }])
    }
  })
  test('\\[...\\] display math blocks and CRLF splitting work identically', () => {
    expect(kinds('Before.\r\n\r\n\\[\r\nE = mc^2\r\n\\]\r\n\r\nAfter.')).toEqual([
      'md:Before.\n',
      'math:\nE = mc^2\n',
      'md:\nAfter.',
    ])
    expect(kinds('Result: \\[a + b\\] done.')).toEqual(['md:Result: ', 'math:a + b', 'md: done.'])
    expect(kinds('Streaming \\[a +')).toEqual(['md:Streaming \\[a +'])
  })
  test('display blocks spanning blank lines stay one formula, either delimiter', () => {
    expect(kinds('Before\n\n\\[\na+b\n\nc+d\n\\]\n\nAfter')).toEqual([
      'md:Before\n',
      'math:\na+b\n\nc+d\n',
      'md:\nAfter',
    ])
    expect(kinds('$$\na\n\nb\n$$')).toEqual(['math:\na\n\nb\n'])
    const segment = splitMath('\\[x^2\\]')[0]
    expect(segment).toEqual({ kind: 'math', tex: 'x^2', source: '\\[x^2\\]', fence: false })
  })
})

describe('splitMath bare TeX environments', () => {
  test('an aligned block typesets whole, prose either side kept, Copy reads it as written', () => {
    const env = '\\begin{aligned}\nx &= y + z \\\\\n&= w\n\\end{aligned}'
    expect(splitMath(`Before.\n\n${env}\n\nAfter.`)).toEqual([
      { kind: 'markdown', text: 'Before.\n' },
      { kind: 'math', tex: env, source: env, fence: false },
      { kind: 'markdown', text: '\nAfter.' },
    ])
  })
  test('a same-line cases block typesets and its tail is prose', () => {
    expect(kinds('\\begin{cases} a & x > 0 \\\\ b & x < 0 \\end{cases} done.')).toEqual([
      'math:\\begin{cases} a & x > 0 \\\\ b & x < 0 \\end{cases}',
      'md: done.',
    ])
  })
  test('display environments and an inner environment close at the outer end', () => {
    expect(kinds('\\begin{equation*}\nE = mc^2\n\\end{equation*}')).toEqual([
      'math:\\begin{equation*}\nE = mc^2\n\\end{equation*}',
    ])
    const nested = '\\begin{equation}\n\\begin{aligned}\nx &= y\n\\end{aligned}\n\\end{equation}'
    expect(kinds(nested)).toEqual([`math:${nested}`])
  })
  test('text environments, mentions, fences, and unclosed blocks stay prose', () => {
    for (const source of [
      '\\begin{itemize}\n\\item x\n\\end{itemize}',
      'Use \\begin{aligned} for alignment and \\end{aligned} to close it.',
      '```markdown\n\\begin{aligned}\nx\n\\end{aligned}\n```',
      '\\begin{aligned}\nx &= y',
      '\\begin{aligned}\\end{aligned}',
      '    \\begin{aligned}\n    x\n    \\end{aligned}',
    ]) expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
  })
})

describe('splitMath nested in blockquotes and lists', () => {
  test('a multiline formula in a blockquote typesets; quoted prose either side stays quoted', () => {
    expect(kinds('> intro\n>\n> $$\n> x^2\n> $$\n> after')).toEqual(['md:> intro\n>', 'math:\nx^2\n', 'md:> after'])
    expect(kinds('> \\[\n> x\n> \\] done')).toEqual(['math:\nx\n', 'md:> done'])
    expect(kinds('>> $$\n>> x\n>> $$')).toEqual(['math:\nx\n'])
  })
  test('a multiline formula in a list item typesets; the list resumes after it', () => {
    expect(kinds('- item\n- $$\n  x^2\n  $$\n- last')).toEqual(['md:- item', 'math:\nx^2\n', 'md:- last'])
    expect(kinds('1. $$x\n   + y$$ tail')).toEqual(['math:x\n+ y', 'md:   tail'])
    expect(kinds('> - $$\n>   x\n>   $$')).toEqual(['math:\nx\n'])
    expect(kinds('- [ ] $$\n  x\n  $$')).toEqual(['math:\nx\n'])
  })
  test('a bare TeX environment in a blockquote typesets whole; quoted prose stays quoted', () => {
    const env = '\\begin{aligned}\nx &= y + z \\\\\n&= w\n\\end{aligned}'
    const quoted = env.split('\n').map(line => `> ${line}`).join('\n')
    expect(splitMath(`> intro\n>\n${quoted}\n> after`)).toEqual([
      { kind: 'markdown', text: '> intro\n>' },
      { kind: 'math', tex: env, source: env, fence: false },
      { kind: 'markdown', text: '> after' },
    ])
    expect(kinds('>> \\begin{cases} a & x > 0 \\end{cases} done')).toEqual([
      'math:\\begin{cases} a & x > 0 \\end{cases}',
      'md:> > done',
    ])
    expect(kinds('- \\begin{aligned}\n  x &= y\n  \\end{aligned}\n- next')).toEqual([
      'math:\\begin{aligned}\nx &= y\n\\end{aligned}',
      'md:- next',
    ])
  })
  test('a quoted text environment, mention, alert, or unclosed environment stays prose', () => {
    for (const source of [
      '> \\begin{itemize}\n> \\item x\n> \\end{itemize}',
      '> Use \\begin{aligned} for alignment and \\end{aligned} to close it.',
      '> [!NOTE]\n> \\begin{aligned}\n> x\n> \\end{aligned}',
      '> \\begin{aligned}\n> x &= y',
      '> \\begin{aligned}\\end{aligned}',
      '>     \\begin{aligned}\n>     x\n>     \\end{aligned}',
    ]) expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
  })
  test('a nested math fence typesets its body; Copy reads the body', () => {
    expect(splitMath('> ```math\n> x^2\n> ```')).toEqual([{ kind: 'math', tex: 'x^2', source: 'x^2', fence: true }])
    expect(splitMath('- ```latex\n  x\n  ```')).toEqual([{ kind: 'math', tex: 'x', source: 'x', fence: true }])
  })
  test('dollars inside a nested non-math fence stay code', () => {
    for (const source of ['> ```sh\n> $$x$$\n> ```', '- ```sh\n  $$x$$\n  ```']) {
      expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
    }
  })
  test('a formula inside a GitHub alert stays with the alert, and a later quote still typesets', () => {
    const alert = '> [!NOTE]\n> $$\n> x\n> $$'
    expect(splitMath(alert)).toEqual([{ kind: 'markdown', text: alert }])
    expect(kinds(`${alert}\n\n> $$\n> y\n> $$`)).toEqual([`md:${alert}\n`, 'math:\ny\n'])
    // Same-line too: the callout renderer splits the quote-stripped body, so it typesets there.
    const sameLine = '> [!NOTE]\n> $$x$$'
    expect(splitMath(sameLine)).toEqual([{ kind: 'markdown', text: sameLine }])
    expect(kinds('$$x$$')).toEqual(['math:x'])
  })
  test('a same-line nested formula leaves no empty quote or bullet row; its tail re-enters the container', () => {
    expect(kinds('> $$x$$')).toEqual(['math:x'])
    expect(kinds('- $$x$$')).toEqual(['math:x'])
    expect(kinds('- [ ] $$x$$')).toEqual(['math:x'])
    expect(kinds('>> $$x$$')).toEqual(['math:x'])
    expect(kinds('> - $$x$$ tail')).toEqual(['math:x', 'md:>   tail'])
    expect(kinds('1. $$x$$ tail')).toEqual(['math:x', 'md:   tail'])
    expect(kinds('- $$x$$\n- next')).toEqual(['math:x', 'md:- next'])
    // Real prose before the formula stays, and the tail still re-enters its container.
    expect(kinds('> see $$x$$ done')).toEqual(['md:> see ', 'math:x', 'md:> done'])
    expect(kinds('- see $$x$$ done')).toEqual(['md:- see ', 'math:x', 'md:  done'])
  })
  test('an unclosed nested formula stays prose while it streams; nested prices stay plain', () => {
    for (const source of ['> $$\n> x', '- $$\n  x', '> $$5 and $$10']) {
      expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
    }
  })
  test('indented code inside a quote or list item is not a formula', () => {
    for (const source of ['>     $$x$$', '-     $$x$$']) {
      expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
    }
  })
  test('indented code at the top level is not a formula; a paragraph continuation still typesets', () => {
    for (const source of [
      'text\n\n    $$x$$\n\nafter',
      'text\n\n    code $$x$$ more\n\nafter',
      '\t$$x$$',
      'text\n\n    \\[x\\]\n\nafter',
      'para\n\n    $$x$$\n    $$y$$\n\nafter',
    ]) {
      expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
    }
    // Up to three spaces still open a formula, and an indented continuation line is prose.
    expect(kinds('   $$x$$')).toEqual(['math:x'])
    expect(kinds('para\n    $$x$$ done')).toEqual(['md:para', 'math:x', 'md: done'])
    expect(kinds('para\n\n    $$x$$\n\nafter $$z$$')).toEqual(['md:para\n\n    $$x$$\n\nafter ', 'math:z'])
  })
})

describe('splitMath footnotes', () => {
  test('a footnote look-alike inside math is TeX; a real footnote after display math stays prose', () => {
    const segments = splitMath('$$a[^x]$$\n\nText[^1].\n\n[^1]: the note')
    expect(segments[0]).toEqual({ kind: 'math', tex: 'a[^x]', source: '$$a[^x]$$', fence: false })
    expect(segments[1]).toEqual({ kind: 'markdown', text: '\nText[^1].\n\n[^1]: the note' })
  })
})

describe('rewriteInlineMath currency guard', () => {
  test('prices stay plain', () => {
    for (const text of ['$5 and $10', 'costs $3.50', '$100-$200', '$5, $10 and $15', 'US$5 and US$10']) {
      expect(rewriteInlineMath(text)).toBe(text)
    }
  })
  test('a price before a formula does not swallow it', () => {
    expect(rewriteInlineMath('paid $5 for $x$ items')).toBe('paid $5 for `x` items')
  })
  test('a formula glued to a following digit is not one', () => {
    expect(rewriteInlineMath('$x$5')).toBe('$x$5')
  })
  test('a price or skill earlier on the line does not pair with a wrapped formula, hiding the chips between', () => {
    expect(rewriteInlineMath('paid $5, see @src/a.ts and ($x^2$) done')).toBe('paid $5, see @src/a.ts and (`x²`) done')
    expect(rewriteInlineMath('$review @src/a.ts then ($x$) please')).toBe('$review @src/a.ts then (`x`) please')
    expect(rewriteInlineMath('paid $5 for **$x$** and *$y$* items')).toBe('paid $5 for **`x`** and *`y`* items')
    expect(rewriteInlineMath('paid $5, earlier $a$ then ($b$) and $c$')).toBe('paid $5, earlier `a` then (`b`) and `c`')
  })
  test('a lone dollar before a wrapped formula is not its opening either', () => {
    expect(rewriteInlineMath('$a ($b$) c$')).toBe('$a (`b`) c$')
    expect(rewriteInlineMath('paid $5 ($x$) and $a ($y$) b$')).toBe('paid $5 (`x`) and $a (`y`) b$')
  })
})

describe('rewriteInlineMath formulas', () => {
  test('inline formulas become Unicode math inside code spans', () => {
    expect(rewriteInlineMath('so $x^2 + y^2$ holds')).toBe('so `x² + y²` holds')
    expect(rewriteInlineMath('$a$ and $b$')).toBe('`a` and `b`')
    expect(rewriteInlineMath('($x$)')).toBe('(`x`)')
    expect(rewriteInlineMath('using \\(\\alpha + \\beta\\) and $`\\gamma^n`$')).toBe('using `α + β` and `γⁿ`')
    expect(rewriteInlineMath('escaped \\\\(x\\\\) stays')).toBe('escaped \\\\(x\\\\) stays')
  })
  test('flanking: a space inside either delimiter means no formula', () => {
    expect(rewriteInlineMath('$ x$')).toBe('$ x$')
    expect(rewriteInlineMath('$x $')).toBe('$x $')
  })
  test('a dollar glued to a word does not open', () => {
    expect(rewriteInlineMath('a$b$c')).toBe('a$b$c')
  })
  test('escaped dollars stay escaped', () => {
    expect(rewriteInlineMath('literal \\$x$ here')).toBe('literal \\$x$ here')
    expect(rewriteInlineMath('cost \\$5, value $x$')).toBe('cost \\$5, value `x`')
  })
  test('code spans and fences are exempt', () => {
    expect(rewriteInlineMath('`$x$` and $y$')).toBe('`$x$` and `y`')
    expect(rewriteInlineMath('```\n$x$\n```\n$y$')).toBe('```\n$x$\n```\n`y`')
  })
  test('indented code is exempt', () => {
    expect(rewriteInlineMath('text\n\n    $x$\n\n$y$')).toBe('text\n\n    $x$\n\n`y`')
  })
  test('an unclosed dollar (still streaming) stays literal', () => {
    expect(rewriteInlineMath('so $x^2 +')).toBe('so $x^2 +')
  })
  test('display delimiters are left to splitMath', () => {
    expect(rewriteInlineMath('$$x$$')).toBe('$$x$$')
  })
  test('dollars in a link destination are the URL’s', () => {
    expect(rewriteInlineMath('[price](https://example.com/a$b$c) and $x$')).toBe('[price](https://example.com/a$b$c) and `x`')
  })
  test('a backtick inside a candidate ends it', () => {
    expect(rewriteInlineMath('$x`y$ and $z$')).toBe('$x`y$ and `z`')
  })
  test('Markdown-escaped parentheses around a word are not a formula', () => {
    expect(rewriteInlineMath('test\\(machines\\): wait')).toBe('test\\(machines\\): wait')
    expect(rewriteInlineMath('a \\(x\\) b')).toBe('a `x` b')
  })
})

describe('splitMath escaped bracket labels', () => {
  test('GitHub-escaped `\\[label\\]` prose stays Markdown; short or TeX bodies stay math', () => {
    for (const source of ['- \\[mobile\\] test\\(machines\\): wait', '\\[Release\\] Bump version to 0.2.3', 'see \\[desktop\\] and \\[daemon\\]']) {
      expect(splitMath(source)).toEqual([{ kind: 'markdown', text: source }])
    }
    expect(kinds('\\[x^2\\]')).toEqual(['math:x^2'])
    expect(kinds('so \\[\\alpha\\] holds')).toEqual(['md:so ', 'math:\\alpha', 'md: holds'])
    expect(kinds('\\[ab\\]')).toEqual(['math:ab'])
  })
})

describe('texToUnicode', () => {
  test('renders Greek letters, sets, relations, fractions, roots, superscripts and subscripts', () => {
    expect(texToUnicode('\\alpha \\le \\beta \\implies x \\in \\mathbb{R}')).toBe('α ≤ β ⇒ x ∈ ℝ')
    expect(texToUnicode('\\frac{a+b}{c} + \\sqrt{x^2 + 1}')).toBe('(a+b)/c + √(x² + 1)')
    expect(texToUnicode('a_i + x_{10}')).toBe('aᵢ + x₁₀')
    expect(texToUnicode('\\text{loss} = \\sum_{i=1}^n y_i')).toBe('loss = ∑ᵢ₌₁ⁿ yᵢ')
  })

  test('argument commands keep their argument instead of gluing the command word to it', () => {
    expect(texToUnicode('\\hat{x} + \\bar{y} + \\vec{v} + \\dot{q}')).toBe('x\u0302 + y\u0304 + v\u20d7 + q\u0307')
    expect(texToUnicode('\\overline{AB} \\underline{x}')).toBe('A̅B̅ x̲')
    expect(texToUnicode('\\binom{n}{k} = \\cfrac{n!}{k!(n-k)!}')).toBe('(n choose k) = n!/(k!(n-k)!)')
    expect(texToUnicode('a \\overset{def}{=} b, x \\underset{n}{\\to} 0')).toBe('a =ᵈᵉᶠ b, x →ₙ 0')
    expect(texToUnicode('a \\equiv b \\pmod{n}, a \\bmod n')).toBe('a ≡ b (mod n), a mod n')
    expect(texToUnicode('\\boxed{x^2} \\not\\in S, a \\not= b')).toBe('[x²] ∉ S, a ≠ b')
    expect(texToUnicode('\\color{red} x + \\textcolor{blue}{y}')).toBe('x + y')
    expect(texToUnicode('\\displaystyle\\sum\\limits_{i=1}^n')).toBe('∑ᵢ₌₁ⁿ')
    expect(rewriteInlineMath('so $\\hat{x}$ holds')).toBe('so `x̂` holds')
  })

  test('font, big operator and labelled arrow commands read instead of gluing', () => {
    expect(texToUnicode('\\mathfrak{g} \\oplus \\mathscr{L} \\mathcal{F}')).toBe('g ⊕ ℒ ℱ')
    expect(texToUnicode('\\mathfrak{R} + \\mathscr{e} + \\boldsymbol{\\alpha} + \\bm{x}')).toBe('ℜ + ℯ + α + x')
    expect(texToUnicode('\\bigcup_{i=1}^n A_i \\cap \\bigcap_j B_j')).toBe('⋃ᵢ₌₁ⁿ Aᵢ ∩ ⋂ⱼ Bⱼ')
    expect(texToUnicode('a \\leqslant b \\longrightarrow c \\Longrightarrow d')).toBe('a ≤ b ⟶ c ⟹ d')
    expect(texToUnicode('x \\xrightarrow{f} y \\xleftarrow[n]{} z')).toBe('x →ᶠ y ←ₙ z')
    expect(texToUnicode('\\sum_{\\substack{i<j\\\\ i \\in S}} a_i')).toBe('∑_(i<j; i ∈ S) aᵢ')
    expect(texToUnicode('\\operatorname*{arg\\,max}_x f(x)')).toBe('arg maxₓ f(x)')
    expect(texToUnicode('\\overrightarrow{AB} \\phantom{x} \\fbox{y} \\colorbox{red}{z}')).toBe('A⃗B⃗ [y] z')
    expect(rewriteInlineMath('so $\\mathfrak{g}$ holds')).toBe('so `g` holds')
  })

  test('an environment inside an inline formula reads as its rows, fences kept', () => {
    expect(rewriteInlineMath('so $\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$ holds'))
      .toBe('so `(a, b; c, d)` holds')
    expect(texToUnicode('f(x) = \\begin{cases} x & x > 0 \\\\ -x & x < 0 \\end{cases}'))
      .toBe('f(x) = {x, x > 0; -x, x < 0')
    expect(texToUnicode('\\begin{aligned} x &= y \\\\ &= z \\end{aligned}')).toBe('x = y; = z')
    expect(texToUnicode('\\begin{array}{cc} a & b \\\\ c & d \\end{array}')).toBe('a, b; c, d')
    expect(texToUnicode('\\begin{bmatrix} \\frac{1}{2} & 0 \\\\ 0 & 1 \\end{bmatrix}')).toBe('[½, 0; 0, 1]')
    // Row spacing, a nested environment in a cell, and braces keep working.
    expect(texToUnicode('\\begin{pmatrix} \\begin{pmatrix} a \\end{pmatrix} \\\\[4pt] b \\end{pmatrix}'))
      .toBe('((a); b)')
    // Unknown and unclosed environments stay literal instead of blanking.
    expect(texToUnicode('\\begin{itemize} x \\end{itemize}')).toBe('beginitemize x enditemize')
    expect(texToUnicode('\\begin{pmatrix} a & b')).toBe('beginpmatrix a & b')
  })

  test('braces over and under a term keep the term, and its label still attaches', () => {
    expect(texToUnicode('\\underbrace{a+b}_{s} + \\overbrace{c+d}^{t}')).toBe('(a+b)ₛ + (c+d)ᵗ')
    expect(texToUnicode('\\|x\\|_2, A \\subsetneq B')).toBe('‖x‖₂, A ⊊ B')
  })
})

import { afterAll, describe, expect, test } from 'bun:test'
import { codeMoreLabel, collectReferenceDefinitions, lineChunks, linkedMedia, linkedVideos, markdownParts, referenceDefinitionText, resolveCrossBlockFootnotes, splitImages, textChunks, visibleCodeChunks, withReferenceDefinitions } from './markdown.tsx'
import { audioReference, videoReference } from '../../../../packages/koko-client/src/responseImages.ts'
import { createStreamingSplitter, splitSpecialBlocks, splitStreamingSettledTail } from '../../../../packages/koko-client/src/specialFences.ts'
import { releaseMermaid, renderMermaid } from './mermaid.ts'
import { renderMermaidSvg } from './mermaidWorker.ts'
import { releaseMath, renderMath, formulaColor } from './math.ts'
import { bloodIdentity } from './blood.ts'

describe('bounded transcript Markdown', () => {
  test('Blood preserves row identity over UTF-16 code units, including isolated surrogates', () => {
    for (const text of ['a'.repeat(8192), 'é🪐\ud800\0\r\n'.repeat(4000), 'b'.repeat(262144)]) {
      let expected = 0x811c9dc5
      for (let i = 0; i < text.length; i++) expected = Math.imul(expected ^ text.charCodeAt(i), 0x01000193)
      expect(bloodIdentity(text)).toBe(expected >>> 0)
    }
    expect(bloodIdentity('short')).toBeUndefined()
    expect(bloodIdentity('x'.repeat(262145))).toBeUndefined()
  })
  test('line and character limits reset independently across cuts', () => {
    const prefix = 'a\n'.repeat(31) + 'b'.repeat(8192 - 62)
    const lines = '\n'.repeat(32)
    expect(lineChunks(prefix + lines + 'tail')).toEqual([prefix, lines, 'tail'])
    expect(lineChunks('')).toEqual([''])
  })
  test('collapsed code counts hidden lines without counting a final newline twice', () => {
    const preview = 'SELECT 1;\n'.repeat(32)
    for (const [tail, expected] of [['COMMIT;', 'Show 1 more line'], ['\nCOMMIT;\n', 'Show 2 more lines']] as const) {
      const source = preview + tail
      expect(codeMoreLabel(source, lineChunks(source)[0]!)).toBe(expected)
    }
    const long = 'x'.repeat(9000)
    expect(codeMoreLabel(long, lineChunks(long)[0]!)).toBe('Show remaining code')
  })

  test('expanding unwrapped code keeps both sides of the preview boundary in one scroller', () => {
    const source = ('x'.repeat(180) + '\n').repeat(70)
    const chunks = lineChunks(source)
    expect(chunks.length).toBeGreaterThan(1)
    expect(visibleCodeChunks(source, chunks, false, false, false)).toEqual([chunks[0]!])
    expect(visibleCodeChunks(source, chunks, true, false, false)).toEqual([source])
    expect(visibleCodeChunks(source, chunks, true, true, false)).toBe(chunks)
    expect(visibleCodeChunks(source, chunks, true, false, true)).toBe(chunks)
  })
  test('wrapped code chunks preserve the entire source and bound each native node', () => {
    const source = Array.from({ length: 5000 }, (_, i) => `const value${i} = ${i};`).join('\n')
    const chunks = lineChunks(source)
    expect(chunks.join('')).toBe(source)
    expect(chunks.every(chunk => chunk.length <= 8192 && (chunk.match(/\n/g)?.length ?? 0) <= 32)).toBe(true)
    expect(chunks.length).toBeGreaterThan(100)
  })
  test('long single lines and unicode stay exact across boundaries', () => {
    const source = 'x'.repeat(8191) + '🪐'.repeat(5000)
    const chunks = lineChunks(source)
    expect(chunks.join('')).toBe(source)
    expect(chunks.every(chunk => chunk.length <= 8193 && !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true)
  })
  test('longer fences preserve shorter fences inside source', () => {
    const parts = markdownParts('Before\n\n````markdown\n```python\nprint(1)\n```\n````\n\nAfter')
    expect(parts.map(part => part.kind)).toEqual(['prose', 'code', 'prose'])
    expect(parts[1]?.text).toBe('```python\nprint(1)\n```')
    expect(parts[1]?.language).toBe('markdown')
  })
  test('code parts record whether the closing fence was seen (#254)', () => {
    expect(markdownParts('```bash\nls\n```')[0]?.closed).toBe(true)
    expect(markdownParts('```bash\nls')[0]?.closed).toBe(false)
    expect(markdownParts('```bash\nls\n```\n\n```sh\npwd')[1]?.closed).toBe(false)
  })
  test('native tables and inline code remain whole in a normal prose block', () => {
    const source = '| Prime | Next |\n| --- | --- |\n| 2 | 3 |\n\nUse `x`.'
    expect(markdownParts(source)).toEqual([{ kind: 'prose', key: '0', text: source, language: undefined }])
    expect(markdownParts(source)).toBe(markdownParts(source))
  })

  // The orchestrator's reply of 2026-10-20 22:18 (thread "Motion phase", event 1845678): its table header was line 32,
  // so the old 32-line split left `|---|---|` and every row as one paragraph of pipes.
  const reply = [
    'The composer tray work is done and merged.', '',
    ...Array.from({ length: 11 }, (_, i) => [`**Point ${i}:** detail ${i}.`, '']).flat(),
    '- one', '- two', '', 'Text before the table.', '',
    '**Still running:**', '',
    '| Agent | Job |', '|---|---|',
    '| Opus · GPUIX native | Menu start delay, hover colour fades, height animations |',
    '| Sonnet · GPUIX dock and overlays | Package 3 |',
    '', 'After they finish: an Opus review of the whole branch, then a PR.',
  ].join('\n')
  test('a table right after a paragraph stays in one piece with its header and delimiter', () => {
    expect(reply.split('\n').indexOf('| Agent | Job |')).toBe(31)
    // The old split (now `lineChunks`, for code) cut right after the header.
    expect(lineChunks(reply)[1]!.startsWith('|---|---|')).toBe(true)
    const chunks = textChunks(reply)
    expect(chunks.join('')).toBe(reply)
    const table = chunks.find(chunk => chunk.includes('| Agent | Job |'))!
    expect(table).toContain('| Agent | Job |\n|---|---|\n| Opus')
    expect(chunks.every(chunk => !chunk.startsWith('|---'))).toBe(true)
  })
  test('pieces split only where a new top-level block starts, and stay bounded', () => {
    const blocks: string[] = []
    for (let i = 0; blocks.join('\n\n').length < 40000; i++) {
      if (i % 7 === 3) blocks.push(`| A | B |\n|---|---|\n${Array.from({ length: 12 }, (_, r) => `| row ${r} | ${i} |`).join('\n')}`)
      else if (i % 5 === 1) blocks.push(Array.from({ length: 6 }, (_, r) => `- item ${r}\n  continuation`).join('\n'))
      else blocks.push(`Paragraph ${i}: ${'words '.repeat(60)}`)
    }
    const long = blocks.join('\n\n')
    const chunks = textChunks(long)
    expect(chunks.join('')).toBe(long)
    expect(chunks.length).toBeGreaterThan(10)
    expect(chunks.slice(1).every(chunk => /^\S/.test(chunk) && !chunk.startsWith('|---'))).toBe(true)
    expect(chunks.every(chunk => chunk.split('\n').length <= 40)).toBe(true)
    // Streaming: every prefix cuts its earlier pieces exactly where the whole reply does.
    for (let end = 1; end <= long.length; end += 131) {
      const prefix = textChunks(long.slice(0, end))
      expect(prefix.slice(0, -1)).toEqual(chunks.slice(0, prefix.length - 1))
    }
  })
  test('a table arriving across deltas is never split from its header', () => {
    for (let end = reply.indexOf('| Agent'); end <= reply.length; end++) {
      const chunks = textChunks(reply.slice(0, end))
      expect(chunks.some(chunk => /(^|\n)\|---/.test(chunk) && !chunk.includes('| Agent | Job |\n|---'))).toBe(false)
    }
  })
  test('only a pathological table splits inside, repeating its header so the rest is still a table', () => {
    const huge = `Intro\n\n| A | B |\n|---|---|\n${Array.from({ length: 700 }, (_, r) => `| r${r} | v |`).join('\n')}\n\nAfter`
    const chunks = textChunks(huge)
    expect(chunks.length).toBeGreaterThan(2)
    expect(chunks.filter(chunk => chunk.startsWith('| A | B |\n|---|---|\n')).length).toBe(chunks.length - 2)
    expect(chunks.join('').length).toBe(huge.length + (chunks.length - 3) * '| A | B |\n|---|---|\n'.length)
  })

  // A fence never ends inside a piece: a piece ends outside every fence it opened. Review 2026-10-21: a reply with a
  // Python block of 20 blank-line-separated `def`s cut at a `def`, so pieces held [1, 0, 1] fences, the middle one
  // rendered as prose and the last one's closing fence swallowed the text after it.
  const openAtEnd = (piece: string) => {
    let fence = ''
    for (const line of piece.split('\n')) {
      const m = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line)
      if (fence) { if (m && m[2]![0] === fence[0] && m[2]!.length >= fence.length && !m[3]!.trim()) fence = '' }
      else if (m && !(m[2]![0] === '`' && m[3]!.includes('`'))) fence = m[2]!
    }
    return fence
  }
  const defs = (n: number, indent = '') => Array.from({ length: n }, (_, i) => [`${indent}def step_${i}(value):`, `${indent}    total = value * ${i}`, `${indent}    return total`, '']).flat()
  test('a fenced code block with blank-line-separated defs is never cut', () => {
    const source = ['Here is the module:', '', '```python', ...defs(20), '```', '', 'After the code, plain text.'].join('\n')
    const chunks = textChunks(source)
    expect(chunks.join('')).toBe(source)
    expect(chunks.map(openAtEnd)).toEqual(chunks.map(() => ''))
    expect(chunks.at(-1)).toContain('After the code')
    expect(chunks.find(chunk => chunk.includes('def step_19'))).toContain('```python')
    // Streaming: no prefix cuts inside the fence either.
    for (let end = 1; end <= source.length; end += 17) expect(textChunks(source.slice(0, end)).slice(0, -1).map(openAtEnd).every(f => !f)).toBe(true)
  })
  test('tilde fences, info strings and fences indented in a list are tracked; inline backticks are not fences', () => {
    const intro = Array.from({ length: 30 }, (_, i) => `Line ${i} of the intro.`)
    const source = [...intro, '', '- The module:', '', '  ~~~py title="step.py"', ...defs(12).map(l => (l ? l : '')), '  ~~~', '', '```not a fence```', '', ...defs(12), 'Done.'].join('\n')
    const chunks = textChunks(source)
    expect(chunks.join('')).toBe(source)
    expect(chunks.map(openAtEnd)).toEqual(chunks.map(() => ''))
    expect(chunks.length).toBeGreaterThan(1)
  })
  test('only a pathological fence splits inside, closing it and opening it again so both halves stay code', () => {
    const source = ['Intro', '', '```ts', ...Array.from({ length: 700 }, (_, i) => (i % 3 === 2 ? '' : `const value${i} = ${i}`)), '```', '', 'After'].join('\n')
    const chunks = textChunks(source)
    expect(chunks.length).toBeGreaterThan(2)
    expect(chunks.map(openAtEnd)).toEqual(chunks.map(() => ''))
    expect(chunks.slice(1, -1).every(chunk => chunk.startsWith('```ts\n') && /\n```\n+$/.test(chunk))).toBe(true)
    expect(chunks.at(-1)).toContain('After')
  })

  // Thread 01a159cb… (ridenation-web), event 1851999: both rendered as blue links, and clicking said the folder was hidden.
  test('images on their own lines become image parts, with captions and sources as written', () => {
    const reply = 'Before.\n\n![Booking form, desktop](.screenshots/times/trip-1280.png)\n![Booking form, Indonesian, 7 h late](.screenshots/times/trip-390-id-extra-day.png)\n\nAfter.'
    expect(markdownParts(reply).map(p => [p.kind, p.text, p.alt])).toEqual([
      ['prose', 'Before.\n', undefined],
      ['image', '.screenshots/times/trip-1280.png', 'Booking form, desktop'],
      ['image', '.screenshots/times/trip-390-id-extra-day.png', 'Booking form, Indonesian, 7 h late'],
      ['prose', '\nAfter.', undefined],
    ])
    expect(splitImages('![a](./shots/one.png) ![b](<shots/two words ä.png> "title")')).toEqual([
      { kind: 'image', alt: 'a', source: './shots/one.png' },
      { kind: 'image', alt: 'b', source: 'shots/two words ä.png' },
    ])
  })
  // #26: an image embedded in a sentence renders as an image between the prose around it, in reading order.
  test('inline images split out of a sentence, preserving order, links and alt text', () => {
    expect(splitImages('See ![the shot](shots/a.png) here.')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'image', alt: 'the shot', source: 'shots/a.png' },
      { kind: 'text', text: ' here.' },
    ])
    // Several in one sentence, beside an ordinary link and a remote source; the sentence keeps its full stop.
    expect(splitImages('Compare [the docs](https://example.test) with ![before](a.png) and ![after](https://example.test/b.png).')).toEqual([
      { kind: 'text', text: 'Compare [the docs](https://example.test) with ' },
      { kind: 'image', alt: 'before', source: 'a.png' },
      { kind: 'text', text: ' and.' },
      { kind: 'image', alt: 'after', source: 'https://example.test/b.png' },
    ])
    // At either end of a line, and across a wrapped paragraph.
    expect(splitImages('![shot](a.png) shows it.\nThe result is ![shot](b.png)')).toEqual([
      { kind: 'image', alt: 'shot', source: 'a.png' },
      { kind: 'text', text: ' shows it.\nThe result is ' },
      { kind: 'image', alt: 'shot', source: 'b.png' },
    ])
    expect(markdownParts('Done: ![shot](a.png) shipped.').map(p => [p.kind, p.text, p.alt])).toEqual([
      ['prose', 'Done: ', undefined],
      ['image', 'a.png', 'shot'],
      ['prose', ' shipped.', undefined],
    ])
    // A source that cannot load still splits, so the existing image card explains it instead of a bare link.
    expect(splitImages('See ![gone](missing.png) here.')[1]).toEqual({ kind: 'image', alt: 'gone', source: 'missing.png' })
  })
  test('inline images in code, links, structure or unsafe sources stay in the text', () => {
    const stays = [
      'Use `![shot](a.png)` in Markdown.', // inline code
      'A span `opens here\n![shot](a.png) and closes` after.', // code span across lines
      'Escaped \\![shot](a.png) here.',
      '[![badge](a.png)](https://example.test) status.', // a link wrapping the image
      'See [the ![shot](a.png) page](https://example.test).', // inside link text
      '**Bold ![shot](a.png) text** here.', // emphasis spanning the image
      '- Item with ![shot](a.png) inside.',
      '> Quoted ![shot](a.png) here.',
      '# Heading ![shot](a.png)',
      '| Cell | ![shot](a.png) |\n| --- | --- |',
      'Header ![shot](a.png) | Cell\n--- | ---',
      'See ![shot](javascript:alert) here.', // a scheme the loader refuses
      'See ![demo](out/demo.mp4) here.', // an inline video embed keeps its rendering
      'See ![missing][nope] here.',
    ]
    for (const text of stays) expect(splitImages(text)).toEqual([{ kind: 'text', text }])
    const fenced = '- item\n\n  ```md\n![shot](a.png)\n  ```'
    expect(splitImages(fenced)).toEqual([{ kind: 'text', text: fenced }])
    // A code example beside a real image: only the real one splits.
    expect(splitImages('Write `![x](a.png)`, like ![real](b.png) here.')).toEqual([
      { kind: 'text', text: 'Write `![x](a.png)`, like ' },
      { kind: 'image', alt: 'real', source: 'b.png' },
      { kind: 'text', text: ' here.' },
    ])
  })

  // A video uses the image syntax on a line of its own; the row is an image part that `ThreadImage` hands to the video card.
  test('a video line is split out like an image and named a video', () => {
    const parts = markdownParts('Recorded the flow:\n\n![demo](out/demo.mp4)\n\nSee ![inline](x.mp4) too.')
    expect(parts.map(p => [p.kind, p.text, p.alt])).toEqual([
      ['prose', 'Recorded the flow:\n', undefined],
      ['image', 'out/demo.mp4', 'demo'],
      ['prose', '\nSee ![inline](x.mp4) too.', undefined],
    ])
    expect(videoReference(parts[1]!.text)).toEqual({ kind: 'local', value: 'out/demo.mp4' })
    expect(videoReference('.screenshots/shot.png')).toBeNull()
  })

  // #417: an ordinary link to a local clip (not only the embed syntax) gets the player below it in a reply.
  test('linked local videos are found in prose, lists, and reference links', () => {
    const text = 'Rendered [the demo](out/demo.mp4) for you.\n\n- [walkthrough](<clips/my walk.webm> "Walk")\n- [again](out/demo.mp4)\n\nSee [the take][take] and [shortcut].\n\n[take]: out/take.mov\n[shortcut]: out/short.m4v'
    expect(linkedVideos(text, collectReferenceDefinitions(text))).toEqual([
      { source: 'out/demo.mp4', alt: 'the demo' },
      { source: 'clips/my walk.webm', alt: 'walkthrough' },
      { source: 'out/take.mov', alt: 'the take' },
      { source: 'out/short.m4v', alt: 'shortcut' },
    ])
    // A standalone local link keeps its link line for the reply row; a remote one keeps today's card only.
    expect(splitImages('[clip.mp4](out/clip.mp4)')).toEqual([
      { kind: 'image', source: 'out/clip.mp4', alt: 'clip.mp4', isVideo: true, link: '[clip.mp4](out/clip.mp4)' },
    ])
    expect(splitImages('[clip](https://example.com/clip.mp4)')).toEqual([
      { kind: 'image', source: 'https://example.com/clip.mp4', alt: 'clip', isVideo: true },
    ])
    expect(markdownParts('Done:\n\n[clip.mp4](out/clip.mp4)')[1]).toMatchObject({ kind: 'image', isVideo: true, link: '[clip.mp4](out/clip.mp4)' })
  })
  // #174: audio references get the same player treatment as video, in every syntax a reply uses.
  test('audio references split out and linked audio is found in prose', () => {
    expect(audioReference('out/voice.mp3')).toEqual({ kind: 'local', value: 'out/voice.mp3' })
    expect(audioReference('https://example.com/v/note.FLAC?x=1')).toEqual({ kind: 'remote', value: 'https://example.com/v/note.FLAC?x=1' })
    expect(audioReference('out/demo.mp4')).toBeNull()
    expect(audioReference('out/voice.aac')).toBeNull()
    expect(splitImages('[voice.mp3](out/voice.mp3)')).toEqual([
      { kind: 'image', source: 'out/voice.mp3', alt: 'voice.mp3', isAudio: true, link: '[voice.mp3](out/voice.mp3)' },
    ])
    expect(splitImages('![Voice note](out/voice.wav)')).toEqual([
      { kind: 'image', source: 'out/voice.wav', alt: 'Voice note', isAudio: true },
    ])
    expect(splitImages('Listen ![Voice](out/voice.m4a) here.')).toEqual([
      { kind: 'text', text: 'Listen ' },
      { kind: 'image', source: 'out/voice.m4a', alt: 'Voice', isAudio: true },
      { kind: 'text', text: ' here.' },
    ])
    expect(splitImages('<audio src="out/voice.ogg" title="Standup"></audio>')).toEqual([
      { kind: 'image', source: 'out/voice.ogg', alt: 'Standup', isAudio: true },
    ])
    expect(markdownParts('Done:\n\n[voice](out/voice.opus)')[1]).toMatchObject({ kind: 'image', isAudio: true, link: '[voice](out/voice.opus)' })
    const text = 'Hear [the note](out/note.mp3) and [the demo](out/demo.mp4), not [online](https://example.com/x.mp3) or `[span](out/span.mp3)`.'
    expect(linkedMedia(text)).toEqual([
      { source: 'out/note.mp3', alt: 'the note', isAudio: true },
      { source: 'out/demo.mp4', alt: 'the demo' },
    ])
    expect(linkedVideos(text)).toEqual([{ source: 'out/demo.mp4', alt: 'the demo' }])
    const fenced = '```md\n[voice](out/voice.mp3)\n```'
    expect(splitImages(fenced)).toEqual([{ kind: 'text', text: fenced }])
    expect(linkedMedia(fenced)).toEqual([])
  })
  test('external, embedded, fenced, code-span, and unsupported video links stay as they are', () => {
    const text = [
      'Watch [online](https://example.com/clip.mp4), ![embed](out/embed.mp4), [movie](out/movie.mkv), and `[span](out/span.mp4)`.',
      '',
      '```md',
      '[fenced](out/fenced.mp4)',
      '```',
      '',
      '[unused]: out/unused.mp4',
    ].join('\n')
    expect(linkedVideos(text, collectReferenceDefinitions(text))).toEqual([])
  })
  test('a resolved inline file reference to a clip gets a player; an unresolved one does not', () => {
    const text = 'Saved to `out/demo.mp4` and `out/missing.mp4`.'
    const resolved = (path: string) => path === 'out/demo.mp4' ? 'out/demo.mp4' : null
    expect(linkedVideos(text, undefined, resolved)).toEqual([{ source: 'out/demo.mp4', alt: 'demo.mp4' }])
    expect(linkedVideos(text)).toEqual([])
  })
  test('a bare image path with spaces still counts as an image line', () => {
    expect(splitImages('![Booking form, outside](/tmp/out/Booking form spät.png)')).toEqual([{ kind: 'image', alt: 'Booking form, outside', source: '/tmp/out/Booking form spät.png' }])
    expect(splitImages('![x](shots/a (1).png "Title")')).toEqual([{ kind: 'image', alt: 'x', source: 'shots/a (1).png' }])
  })

  // Reference-style links resolve document-wide, but pieces render as separate documents, so the definitions a
  // piece needs are collected from the whole document and carried into it.
  const definitionsOf = (text: string) => [...collectReferenceDefinitions(text).values()]
  const carried = (text: string) => referenceDefinitionText(collectReferenceDefinitions(text).values())
  test('definitions collect after a fence, after a quoted heading, and from blockquotes and list items', () => {
    const afterFence = 'See [the guide][guide] first.\n\n```ts\nconst x = 1\n```\n\n[guide]: https://example.test/guide "Guide"'
    expect(definitionsOf(afterFence)).toEqual([{ label: 'guide', destination: 'https://example.test/guide', title: 'Guide' }])
    const afterQuotedHeading = 'See [the guide][guide].\n\n> # Notes\n\n[guide]: /docs/guide'
    expect(definitionsOf(afterQuotedHeading)).toEqual([{ label: 'guide', destination: '/docs/guide' }])
    expect(definitionsOf('> [quoted]: /q\n\n- [listed]: /l\n\n[quoted] and [listed]')).toEqual([
      { label: 'quoted', destination: '/q' }, { label: 'listed', destination: '/l' },
    ])
    // Destination and title may sit on the following line; labels match case-insensitively with whitespace collapsed.
    expect(definitionsOf('[Multi  Word]:\n  <docs/two words.md>\n  \'The title\'\n\n[multi word]')).toEqual([
      { label: 'Multi Word', destination: 'docs/two words.md', title: 'The title' },
    ])
    expect(carried('[Multi  Word]:\n  <docs/two words.md>\n  \'The title\'')).toBe('[Multi Word]: <docs/two words.md> "The title"')
  })
  test('definitions inside fences, code spans, indented code and HTML blocks are not definitions', () => {
    const fenced = '```md\n[inside]: /fence\n```\n\n[inside]'
    expect(definitionsOf(fenced)).toEqual([])
    const spanned = 'A span opens `here\n[inside]: /span\nand closes` after.\n\n[inside]'
    expect(definitionsOf(spanned)).toEqual([])
    expect(definitionsOf('Text.\n\n    [inside]: /indented\n\n[inside]')).toEqual([])
    expect(definitionsOf('<div>\n[inside]: /html\n</div>\n\n[inside]')).toEqual([])
    expect(definitionsOf('<!--\n[inside]: /comment\n-->\n\n[inside]')).toEqual([])
    // Trailing prose makes the line a paragraph, and footnotes keep their own syntax.
    expect(definitionsOf('[not]: /url for details\n\n[not]')).toEqual([])
    expect(definitionsOf('[^1]: A footnote.\n\nText[^1].')).toEqual([])
    expect(definitionsOf('See [a][x].\n\n`[x]: /code`\n\n[x]: /real')).toEqual([{ label: 'x', destination: '/real' }])
  })
  test('the first definition wins across the whole document, and pieces carry it ahead of later duplicates', () => {
    const text = 'First [use][x].\n\n[x]: /first\n\nSecond [use][x].\n\n[x]: /second'
    expect(definitionsOf(text)).toEqual([{ label: 'x', destination: '/first' }])
    const piece = withReferenceDefinitions('Second [use][x].\n\n[x]: /second', carried(text))
    expect(piece.indexOf('[x]: /first')).toBeLessThan(piece.indexOf('[x]: /second'))
  })
  test('a definition in a later chunk resolves uses in earlier chunks without changing the pieces', () => {
    const blocks = ['Start with [the guide][guide].', ...Array.from({ length: 30 }, (_, i) => `Paragraph ${i}: ${'words '.repeat(50)}`), '[guide]: /docs/guide']
    const long = blocks.join('\n\n')
    const chunks = textChunks(long)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toBe(long)
    expect(chunks[0]).toContain('[the guide][guide]')
    expect(chunks[0]).not.toContain('[guide]:')
    const definitions = carried(long)
    expect(definitions).toBe('[guide]: /docs/guide')
    for (const chunk of chunks) expect(withReferenceDefinitions(chunk, definitions)).toContain('[guide]: /docs/guide')
    // A definition right after a fence reaches the prose before the fence the same way.
    const fenced = ['See [the guide][guide].', ...Array.from({ length: 20 }, (_, i) => `Filler ${i}.`), '```ts\nconst x = 1\n```', '[guide]: /docs/guide'].join('\n\n')
    const parts = markdownParts(fenced)
    expect(parts.map(p => p.kind)).toEqual(['prose', 'code', 'prose'])
    expect(withReferenceDefinitions(parts[0]!.text, carried(fenced))).toContain('[guide]: /docs/guide')
  })
  test('a definition arriving mid-stream resolves earlier pieces once it lands, and only then changes them', () => {
    const blocks = ['Start with [the guide][guide].', ...Array.from({ length: 30 }, (_, i) => `Paragraph ${i}: ${'words '.repeat(50)}`)]
    const before = blocks.join('\n\n')
    const after = `${before}\n\n[guide]: /docs/guide`
    expect(carried(before)).toBe('')
    const settled = textChunks(before), whole = textChunks(after)
    expect(whole[0]).toBe(settled[0])
    // While the definition streams in, earlier pieces keep their text; the carried definitions appear with it.
    for (let end = before.length; end <= after.length; end++) {
      const prefix = after.slice(0, end)
      expect(textChunks(prefix).slice(0, -1)).toEqual(whole.slice(0, textChunks(prefix).length - 1))
      if (end <= before.length + 2) expect(carried(prefix)).toBe('')
    }
    expect(carried(after)).toBe('[guide]: /docs/guide')
    expect(withReferenceDefinitions(settled[0]!, carried(after))).toContain('[guide]: /docs/guide')
    // With no definitions, carrying changes nothing: short documents render exactly as before.
    expect(withReferenceDefinitions('Short [link](/url).', carried('Short [link](/url).'))).toBe('Short [link](/url).')
    expect(markdownParts('Short [link][x].\n\n[x]: /url')).toEqual([{ kind: 'prose', key: '0', text: 'Short [link][x].\n\n[x]: /url', language: undefined }])
  })
  test('reference-style images on their own lines resolve through definitions anywhere in the document', () => {
    const afterFence = 'Before.\n\n![shot][img]\n\n```ts\nconst x = 1\n```\n\n[img]: shots/one.png "Shot"'
    expect(markdownParts(afterFence).map(p => [p.kind, p.text, p.alt])).toEqual([
      ['prose', 'Before.\n', undefined],
      ['image', 'shots/one.png', 'shot'],
      ['code', 'const x = 1', undefined],
      ['prose', '\n[img]: shots/one.png "Shot"', undefined],
    ])
    expect(splitImages('![collapsed][] ![shortcut] ![inline](a.png)\n\n[collapsed]: b.png\n[shortcut]: c.png')).toEqual([
      { kind: 'image', alt: 'collapsed', source: 'b.png' },
      { kind: 'image', alt: 'shortcut', source: 'c.png' },
      { kind: 'image', alt: 'inline', source: 'a.png' },
      { kind: 'text', text: '\n[collapsed]: b.png\n[shortcut]: c.png' },
    ])
    // An undefined reference image stays literal text, and one inside a fence is code.
    expect(splitImages('![missing][nope]\n\nText.')).toEqual([{ kind: 'text', text: '![missing][nope]\n\nText.' }])
    expect(splitImages('```md\n![shot][img]\n```\n\n[img]: a.png')).toEqual([{ kind: 'text', text: '```md\n![shot][img]\n```\n\n[img]: a.png' }])
    // An inline reference image inside a sentence resolves through the definitions and splits like an inline one.
    expect(splitImages('See ![shot][img] here.\n\n[img]: a.png')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'image', alt: 'shot', source: 'a.png' },
      { kind: 'text', text: ' here.\n\n[img]: a.png' },
    ])
    expect(splitImages('See ![shot] here.\n\n[shot]: a.png')[1]).toEqual({ kind: 'image', alt: 'shot', source: 'a.png' })
  })
  test('handles CRLF line endings consistently for definitions, fences, and own-line images', () => {
    const doc = 'Before.\r\n\r\n![Shot](a.png)\r\n\r\n```ts\r\nconst x = 1\r\n```\r\n\r\n[ref]: https://example.com\r\n[clip](out/clip.mp4)\r\n'
    expect(referenceDefinitionText(collectReferenceDefinitions(doc).values())).toBe('[ref]: https://example.com')
    const imgs = splitImages('Intro\r\n\r\n![Shot](a.png)\r\n\r\n[clip](out/clip.mp4)\r\n')
    expect(imgs.filter(s => s.kind === 'image')).toEqual([
      { kind: 'image', alt: 'Shot', source: 'a.png' },
      { kind: 'image', alt: 'clip', source: 'out/clip.mp4', isVideo: true, link: '[clip](out/clip.mp4)' },
    ])
    const parts = markdownParts(doc)
    expect(parts.filter(p => p.kind === 'code')[0]?.closed).toBe(true)
    expect(parts.filter(p => p.kind === 'image').length).toBe(2)
  })
})

describe('specialFences & worker diagrams/math', () => {
  afterAll(() => {
    releaseMermaid()
    releaseMath()
  })
  test('splitSpecialBlocks lifts closed mermaid, svg, suggestion, diff, and details blocks cleanly', () => {
    const md = [
      'Intro',
      '',
      '```mermaid',
      'graph TD; A-->B;',
      '```',
      '',
      '```svg',
      '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
      '```',
      '',
      '```suggestion:-1+2',
      'const safe = true',
      '```',
      '',
      '<details open>',
      '<summary><b>Extra</b> info</summary>',
      '',
      '```mermaid',
      'graph LR; X-->Y;',
      '```',
      '',
      '```md',
      '</details>',
      '```',
      '</details>',
      '',
      '```mermaid',
      'graph TD; Unclosed',
    ].join('\n')
    const blocks = splitSpecialBlocks(md)
    expect(blocks?.map(b => b.kind)).toEqual([
      'markdown',
      'mermaid',
      'svg',
      'suggestion',
      'details',
      'markdown',
    ])
    const sug = blocks?.find(b => b.kind === 'suggestion')
    expect(sug).toEqual({ kind: 'suggestion', code: 'const safe = true', range: '-1+2' })
    const det = blocks?.find(b => b.kind === 'details')
    expect(det && det.kind === 'details' ? { summary: det.summary, open: det.open } : null).toEqual({ summary: 'Extra info', open: true })
    expect(det && det.kind === 'details' ? det.body : '').toContain('```mermaid')
    // Unclosed tail stays markdown
    expect(blocks?.at(-1)).toMatchObject({ kind: 'markdown' })
  })
  test('a details or div block opened mid-line keeps its enclosed text, streamed chunk by chunk', () => {
    const chunks = ['Here is the result <details><summary>More</summary>', 'hidden ', 'text</details> done']
    let streamed = ''
    for (const chunk of chunks) {
      streamed += chunk
      const blocks = splitSpecialBlocks(streamed)
      const visible = blocks ? blocks.map(b => b.kind === 'details' ? `${b.summary} ${b.body}` : 'text' in b ? b.text : '').join(' ') : streamed
      if (streamed.includes('hidden')) expect(visible).toContain('hidden')
    }
    const blocks = splitSpecialBlocks(streamed)
    expect(blocks?.map(b => b.kind)).toEqual(['markdown', 'details', 'markdown'])
    const det = blocks?.find(b => b.kind === 'details')
    expect(det && det.kind === 'details' ? det.body : '').toContain('hidden text')
    expect(splitStreamingSettledTail(`${streamed}\n\nNext`)).not.toBeNull()
    const div = splitSpecialBlocks('Result <div>inner **text**</div> done')
    expect(div?.map(b => b.kind)).toEqual(['markdown'])
    expect(div?.[0] && 'text' in div[0] ? div[0].text : '').toBe('Result inner **text** done')
    expect(splitSpecialBlocks('Use `<details><summary>x</summary>y</details>` literally')).toBeNull()
  })
  test('splitStreamingSettledTail splits only past the last already-closed special block', () => {
    expect(splitStreamingSettledTail('Plain prose streaming')).toBeNull()
    expect(splitStreamingSettledTail('```mermaid\ngraph TD\nA-->B')).toBeNull()
    const streaming = '```mermaid\ngraph TD\nA-->B\n```\n\nNow typing ```ts\nconst x'
    expect(splitStreamingSettledTail(streaming)).toEqual({
      settled: '```mermaid\ngraph TD\nA-->B\n```',
      tail: '\nNow typing ```ts\nconst x',
    })
  })
  test('streaming skips ordinary lines but respects nesting, CRLF and unfinished fences', () => {
    const nested = '~~~~md\n```diff\n+literal\n```\n~~~~'
    const settled = nested + '\n  ```DiFf\r\n' + '+added\r\n'.repeat(300) + '   ````  \r'
    expect(splitStreamingSettledTail(nested)).toBeNull()
    expect(splitStreamingSettledTail(settled + '\n\n~~~svg\n<svg>')).toEqual({ settled, tail: '\n~~~svg\n<svg>' })
    expect(splitStreamingSettledTail(settled + 'x')).toBeNull()
    expect(splitStreamingSettledTail('$$x$$\r\n\nnext')).toEqual({ settled: '$$x$$\r', tail: '\nnext' })
  })
  test('incremental splits reconsider a provisional close and reset after an edit', () => {
    const split = createStreamingSplitter()
    const fence = '~~~diff\r\n+x\r\n~~~'
    expect(split(fence)).toEqual({ settled: fence, tail: '' })
    expect(split(fence + 'x')).toBeNull()
    const closed = fence + 'x\n~~~'
    expect(split(closed + '\nnext')).toEqual({ settled: closed, tail: 'next' })
    expect(split(closed.replace('diff', 'text') + '\nnext')).toBeNull()
    for (const text of ['$$a\n+b$$\nrest', '<details>\n~~~\n</details>\n~~~\n</details>\nend', 'a\n\\[x\\]\nmore']) {
      for (let i = 0; i <= text.length; i++) expect(split(text.slice(0, i))).toEqual(splitStreamingSettledTail(text.slice(0, i)))
    }
  })
  test('renderMermaid (pele) and renderMath (mathjax) produce valid SVG files with concrete dimensions', async () => {
    const flowSvg = renderMermaidSvg('flowchart LR\n  A[Start] --> B[End]', true)
    expect(flowSvg.ok).toBe(true)
    if (flowSvg.ok) {
      expect(flowSvg.svg).toStartWith('<svg ')
      expect(flowSvg.svg).toEndWith('</svg>')
      expect(flowSvg.svg).not.toMatch(/\s\/\s+[a-z-]+=/i)
      expect(flowSvg.svg).toContain('rx="6"/>')
    }
    const seqSvg = renderMermaidSvg('sequenceDiagram\n  User->>App: open\n  App-->>User: ok', true)
    expect(seqSvg.ok).toBe(true)
    if (seqSvg.ok) {
      expect(seqSvg.svg).not.toMatch(/\s\/\s+[a-z-]+=/i)
    }
    const diagram = await renderMermaid('graph TD\n  A[Start] --> B[End]', true)
    expect(diagram).not.toBeNull()
    expect(diagram!.width).toBeGreaterThan(0)
    expect(diagram!.height).toBeGreaterThan(0)
    const formula = await renderMath('\\frac{a+b}{c}', formulaColor('#27272a', false), 18)
    expect(formula).not.toBeNull()
    expect(formula!.width).toBeGreaterThan(0)
    expect(formula!.height).toBeGreaterThan(0)
  })
  test('resolveCrossBlockFootnotes rewrites defined citations across split blocks without touching code', () => {
    const defs = new Set(['1'])
    expect(resolveCrossBlockFootnotes('See claim[^1] and `[^1]` and [^missing].', defs)).toBe('See claim[1] and `[^1]` and [^missing].')
  })
})

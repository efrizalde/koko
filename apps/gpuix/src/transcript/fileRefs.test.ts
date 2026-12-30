import { describe, expect, test } from 'bun:test'
import { chatLink } from '../../../../packages/koko-client/src/chatLinks.ts'
import { bareAbsolutePathCandidates, fileRefCandidate, fileRefCandidates, linkifyBareAbsolutePaths, linkifyFileRefs, MAX_BARE_PATHS } from '../../../../packages/koko-client/src/fileRefs.ts'
import { fromLine } from './markdown.tsx'
import { evictUnused } from './fileRefs.ts'

// The reply that showed the inconsistency (thread "Everlace launch status check").
const reply = [
  'Fixed `src/dashboard/UnlockPremium.tsx` and the price in `harga-undangan-digital.ts:100`.',
  'Mail lives in `src/server/email/templates.ts#L183`; see [the plan](docs/plan.md) and [`notes.md`](notes.md).',
  'Routes `/panduan` and `/api/health` are up on `test.everlace.cc` (`#52`, `v1.2.3`, `useState`, `e.g.`).',
  'Live at `https://test.everlace.cc/api/health`.',
  '```ts',
  'import x from `src/inside/fence.ts`',
  '```',
].join('\n')

const files: Record<string, string> = {
  'src/dashboard/UnlockPremium.tsx': 'src/dashboard/UnlockPremium.tsx',
  'harga-undangan-digital.ts': 'src/lib/harga-undangan-digital.ts',
  'src/server/email/templates.ts': 'src/server/email/templates.ts',
}

describe('inline code file references', () => {
  test('only path-like spans outside fences and links are candidates', () => {
    expect(fileRefCandidates(reply)).toEqual([
      'src/dashboard/UnlockPremium.tsx',
      // Suffixed spans ask for their exact text first, then the shortened path.
      'harga-undangan-digital.ts:100',
      'harga-undangan-digital.ts',
      'src/server/email/templates.ts#L183',
      'src/server/email/templates.ts',
      '/panduan',
      '/api/health',
      'test.everlace.cc',
    ])
    expect(fileRefCandidate('lib.rs:42:7')).toEqual({ text: 'lib.rs:42:7', path: 'lib.rs', line: 42 })
    expect(fileRefCandidate('a b.ts')).toBeNull()
    expect(fileRefCandidate('src/')).toBeNull()
  })

  test('well-known extensionless names are candidates and link once resolved', () => {
    const names = ['Gemfile', 'Pipfile', 'Tiltfile', 'Fastfile', 'Podfile', 'NOTICE', '.python-version', 'BUILD']
    for (const name of names) expect(fileRefCandidate(name)).toEqual({ text: name, path: name })
    expect(fileRefCandidate('Gemfile:12')).toEqual({ text: 'Gemfile:12', path: 'Gemfile', line: 12 })
    expect(fileRefCandidate('useState')).toBeNull()
    const out = linkifyFileRefs('see `Pipfile` and `Tiltfile` and `Gemfile`', path => path)
    expect(out).toBe('see [`Pipfile`](<Pipfile>) and [`Tiltfile`](<Tiltfile>) and [`Gemfile`](<Gemfile>)')
    // Unresolved well-known names stay code, like any other candidate.
    expect(linkifyFileRefs('see `Pipfile`', () => null)).toBe('see `Pipfile`')
  })

  test('resolved spans become links around the same code; the rest stay code', () => {
    const out = linkifyFileRefs(reply, path => files[path] ?? null)
    expect(out).toContain('Fixed [`src/dashboard/UnlockPremium.tsx`](<src/dashboard/UnlockPremium.tsx>)')
    expect(out).toContain('[`harga-undangan-digital.ts:100`](<src/lib/harga-undangan-digital.ts#L100>)')
    expect(out).toContain('[`src/server/email/templates.ts#L183`](<src/server/email/templates.ts#L183>)')
    expect(out).toContain('[`notes.md`](notes.md)')
    expect(out).toContain('Routes `/panduan` and `/api/health` are up on `test.everlace.cc`')
    expect(out).toContain('Live at [`https://test.everlace.cc/api/health`](<https://test.everlace.cc/api/health>).')
    expect(out).toContain('import x from `src/inside/fence.ts`')
    // Nothing resolved yet: only the URL changes, so a settled answer renders plain first.
    expect(linkifyFileRefs('see `a.ts`', () => undefined)).toBe('see `a.ts`')
  })

  test('the link opens the file at its line through the existing chat link parser', () => {
    expect(chatLink('<src/lib/harga-undangan-digital.ts#L100>')).toEqual({ kind: 'file', path: 'src/lib/harga-undangan-digital.ts', line: 100 })
    expect(chatLink('<https://test.everlace.cc/api/health>')).toEqual({ kind: 'external', url: 'https://test.everlace.cc/api/health' })
    const odd = linkifyFileRefs('`odd%name.ts`', () => 'odd%name.ts')
    expect(chatLink(/\]\((.*)\)$/.exec(odd)![1]!)).toEqual({ kind: 'file', path: 'odd%name.ts' })
  })

  test('a file whose name literally ends in :number wins over the line reading', () => {
    const both: Record<string, string> = { 'docs/report.md:42': 'docs/report.md:42', 'docs/report.md': 'docs/report.md' }
    const exact = linkifyFileRefs('see `docs/report.md:42`', path => both[path] ?? null)
    expect(exact).toBe('see [`docs/report.md:42`](<docs/report.md%3A42>)')
    // The encoded separator keeps the chat link parser from splitting off a line.
    expect(chatLink(/\]\((.*)\)$/.exec(exact)![1]!)).toEqual({ kind: 'file', path: 'docs/report.md:42' })
    // Only the shortened path on disk: the suffix is a line reference, as before.
    const fallback = linkifyFileRefs('see `docs/report.md:42`', path => (path === 'docs/report.md' ? path : null))
    expect(fallback).toBe('see [`docs/report.md:42`](<docs/report.md#L42>)')
    // A literal #L name wins the same way; without it, #L keeps its line reading.
    const hash = linkifyFileRefs('see `src/app.ts#L10`', path => (path === 'src/app.ts#L10' ? path : 'src/app.ts'))
    expect(hash).toBe('see [`src/app.ts#L10`](<src/app.ts%23L10>)')
    expect(chatLink(/\]\((.*)\)$/.exec(hash)![1]!)).toEqual({ kind: 'file', path: 'src/app.ts#L10' })
    const hashFallback = linkifyFileRefs('see `src/app.ts#L10`', path => (path === 'src/app.ts' ? path : null))
    expect(hashFallback).toBe('see [`src/app.ts#L10`](<src/app.ts#L10>)')
    // A trailing colon without digits is not a suffix and stays untouched.
    expect(fileRefCandidates('see `notes.md:`')).toEqual([])
    expect(linkifyFileRefs('see `notes.md:`', () => 'notes.md')).toBe('see `notes.md:`')
  })

  // Review 2026-10-21: past 2,000 spans the cache was cleared whole, so links on screen turned back into code.
  test('a full cache drops the least recently shown answers, never one a mounted row shows', () => {
    const cache = new Map(Array.from({ length: 6 }, (_, i) => [`p${i}`, { file: `p${i}`, at: 0 }] as const))
    evictUnused(cache, new Map([['p0', 1], ['p2', 2]]), 3)
    expect([...cache.keys()]).toEqual(['p0', 'p2', 'p5'])
    evictUnused(cache, new Map([['p0', 1], ['p2', 1], ['p5', 1]]), 1)
    expect([...cache.keys()]).toEqual(['p0', 'p2', 'p5'])
  })

  test('a linked preview starts a few lines above its line', () => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
    expect(fromLine(text, 10)).toEqual({ text: text.slice(text.indexOf('line 7')), start: 7 })
    expect(fromLine(text, 2)).toEqual({ text, start: 1 })
    expect(fromLine(text, 99)).toEqual({ text, start: 1 })
    expect(fromLine(text, undefined).start).toBe(1)
  })
})

describe('bare absolute paths in prose', () => {
  const confirmed: Record<string, string> = {
    '/home/me/app/src/main.ts': 'src/main.ts',
    '/tmp/scratch/plan.md': '/tmp/scratch/plan.md',
    '/a/one.ts': '/a/one.ts',
    '/b/two.ts': '/b/two.ts',
    '/c/three.ts': '/c/three.ts',
    '/d/four.ts': '/d/four.ts',
    'C:\\Users\\me\\app.ts': 'C:\\Users\\me\\app.ts',
    'C:/Users/me/b.ts': 'C:/Users/me/b.ts',
  }
  const confirm = (path: string) => confirmed[path] ?? null

  test('a confirmed workspace file links to its workspace path; a missing file stays plain', () => {
    const text = 'See /home/me/app/src/main.ts and /tmp/scratch/plan.md. Missing /nope/missing.ts stays plain.'
    expect(bareAbsolutePathCandidates(text)).toEqual(['/home/me/app/src/main.ts', '/tmp/scratch/plan.md', '/nope/missing.ts'])
    expect(linkifyBareAbsolutePaths(text, confirm)).toBe(
      'See [/home/me/app/src/main.ts](<src/main.ts>) and [/tmp/scratch/plan.md](</tmp/scratch/plan.md>). Missing /nope/missing.ts stays plain.',
    )
    // Nothing answered yet: the reply renders plain first, as code spans do.
    expect(linkifyBareAbsolutePaths(text, () => undefined)).toBe(text)
  })

  test('two paths joined by punctuation link as two links', () => {
    const text = 'Files /a/one.ts,/b/two.ts; /c/three.ts:/d/four.ts end'
    expect(bareAbsolutePathCandidates(text)).toEqual(['/a/one.ts', '/b/two.ts', '/c/three.ts', '/d/four.ts'])
    expect(linkifyBareAbsolutePaths(text, confirm)).toBe(
      'Files [/a/one.ts](</a/one.ts>),[/b/two.ts](</b/two.ts>); [/c/three.ts](</c/three.ts>):[/d/four.ts](</d/four.ts>) end',
    )
  })

  test('prose punctuation is not swallowed into the path', () => {
    const text = '(see /a/one.ts) and "/b/two.ts" and \'/c/three.ts\'.'
    expect(linkifyBareAbsolutePaths(text, confirm)).toBe(
      '(see [/a/one.ts](</a/one.ts>)) and "[/b/two.ts](</b/two.ts>)" and \'[/c/three.ts](</c/three.ts>)\'.',
    )
    expect(bareAbsolutePathCandidates('Route /api/health is up, see /panduan.')).toEqual(['/api/health'])
    expect(bareAbsolutePathCandidates('Route file is /home/me/app/[id]/page.ts and /home/me/a(b).ts.')).toEqual(['/home/me/app/[id]/page.ts', '/home/me/a(b).ts'])
    expect(linkifyBareAbsolutePaths('Route /api/health is up.', confirm)).toBe('Route /api/health is up.')
  })

  test('code spans, fences, existing links, and URLs keep their current handling', () => {
    const text = [
      'Code `/a/one.ts` and [label](/b/two.ts) and [/c/three.ts](/d/four.ts) and </a/one.ts>.',
      'Live at https://example.com/a/one.ts and file:///b/two.ts, relative src/main.ts and ~/c/three.ts.',
      '```',
      '/d/four.ts',
      '```',
      '[ref]: /a/one.ts',
    ].join('\n')
    expect(bareAbsolutePathCandidates(text)).toEqual([])
    expect(linkifyBareAbsolutePaths(text, confirm)).toBe(text)
  })

  test('an inner fence with a language tag stays inside the outer fence', () => {
    const text = [
      '```md',
      'example:',
      '```ts',
      'import x from `src/inside/fence.ts` and /a/inside.ts',
      '```',
      'after `src/after.ts` and /a/after.ts',
    ].join('\n')
    expect(fileRefCandidates(text)).toEqual(['src/after.ts'])
    expect(bareAbsolutePathCandidates(text)).toEqual(['/a/after.ts'])
    expect(linkifyFileRefs(text, path => path)).toContain('import x from `src/inside/fence.ts`')
    expect(linkifyFileRefs(text, path => path)).toContain('after [`src/after.ts`](<src/after.ts>)')
    // A backtick in the info string makes the line prose, so what follows is not fenced code.
    expect(fileRefCandidates('```see `src/inline.ts` here\nthen `src/after.ts`')).toEqual(['src/after.ts'])
  })

  test('windows drive paths and line suffixes link like other file links', () => {
    const text = 'Win C:\\Users\\me\\app.ts:42 and C:/Users/me/b.ts#L7.'
    expect(bareAbsolutePathCandidates(text)).toEqual(['C:\\Users\\me\\app.ts', 'C:/Users/me/b.ts'])
    const out = linkifyBareAbsolutePaths(text, confirm)
    expect(out).toBe('Win [C:\\\\Users\\\\me\\\\app.ts:42](<C:/Users/me/app.ts#L42>) and [C:/Users/me/b.ts#L7](<C:/Users/me/b.ts#L7>).')
    // The destination opens the same file at the same line through the chat link parser.
    expect(chatLink('<C:/Users/me/app.ts#L42>')).toEqual({ kind: 'file', path: 'C:/Users/me/app.ts', line: 42 })
  })

  test('linkification stays bounded per reply', () => {
    const text = Array.from({ length: MAX_BARE_PATHS + 5 }, (_, i) => `/a/file${i}.ts`).join(' ')
    expect(bareAbsolutePathCandidates(text)).toHaveLength(MAX_BARE_PATHS)
    const out = linkifyBareAbsolutePaths(text, path => path)
    expect(out.match(/\]\(</g)).toHaveLength(MAX_BARE_PATHS)
    expect(out).toContain(`/a/file${MAX_BARE_PATHS}.ts`)
    expect(out).not.toContain(`[/a/file${MAX_BARE_PATHS}.ts]`)
  })
})

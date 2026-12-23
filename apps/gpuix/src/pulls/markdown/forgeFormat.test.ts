import { describe, expect, test } from 'bun:test'
import { detectForge, formatForgeMarkdown } from './forgeFormat.ts'

describe('forgeFormat', () => {
  test('detectForge identifies GitHub, GitLab, Bitbucket, Gitea/Forgejo, and Azure DevOps URLs', () => {
    expect(detectForge('https://github.com/acme/api/pull/42')).toEqual({
      forge: 'github',
      origin: 'https://github.com',
      repoBase: 'https://github.com/acme/api',
    })
    expect(detectForge('https://gitlab.example.com/group/sub/repo/-/merge_requests/15')).toEqual({
      forge: 'gitlab',
      origin: 'https://gitlab.example.com',
      repoBase: 'https://gitlab.example.com/group/sub/repo',
    })
    expect(detectForge('https://bitbucket.org/team/repo/pull-requests/7')).toEqual({
      forge: 'bitbucket',
      origin: 'https://bitbucket.org',
      repoBase: 'https://bitbucket.org/team/repo',
    })
    expect(detectForge('https://codeberg.org/org/repo/pulls/9')).toEqual({
      forge: 'gitea',
      origin: 'https://codeberg.org',
      repoBase: 'https://codeberg.org/org/repo',
    })
    expect(detectForge('https://dev.azure.com/org/proj/_git/repo/pullrequest/3')).toEqual({
      forge: 'azure',
      origin: 'https://dev.azure.com',
      repoBase: 'https://dev.azure.com/org/proj/_git/repo',
    })
  })

  test('handles HTML comments, kbd, sup/sub, picture, HTML tables, emojis, and code exemption', () => {
    const input = [
      '<!-- secret comment -->',
      'Press <kbd>Ctrl+F</kbd> for x<sup>2</sup> + H<sub>2</sub>O :rocket:',
      '',
      '<picture><source srcset="https://e/dark.png"><img src="https://e/light.png" alt="Demo"></picture>',
      '',
      '<table><tr><th>Col A</th><th>Col B</th></tr><tr><td><a href="https://e/x">X</a><br>line2</td><td><code>v</code></td></tr></table>',
      '',
      'Closes #456. Keep `<!-- literal -->` and `#123` inside code and [x](#1) intact.',
      '',
      '```md',
      ':rocket: #123 <kbd>Skip</kbd>',
      '```',
    ].join('\n')
    const out = formatForgeMarkdown(input, { url: 'https://github.com/acme/api/pull/1' })
    expect(out).not.toContain('secret comment')
    expect(out).toContain('Press `Ctrl+F` for x² + H₂O 🚀')
    expect(out).toContain('<img src="https://e/light.png" alt="Demo">')
    expect(out).toContain('| Col A | Col B |')
    expect(out).toContain('| [X](https://e/x) line2 | `v` |')
    expect(out).toContain('`<!-- literal -->`')
    expect(out).toContain('`#123`')
    expect(out).toContain('[#456](https://github.com/acme/api/issues/456)')
    expect(out).toContain('[x](#1)')
    expect(out).toContain('```md\n:rocket: #123 <kbd>Skip</kbd>\n```')
  })

  test('formats GitLab uploads, MR refs, scoped labels, and [[_TOC_]]', () => {
    const input = [
      '[[_TOC_]]',
      '',
      '## Architecture :rocket:',
      '',
      'See !12, #45, @alice, commit abc1234, ~bug ~"team::core", and ![shot](/uploads/abc/img.png).',
    ].join('\n')
    const out = formatForgeMarkdown(input, { url: 'https://gitlab.example.com/group/app/-/merge_requests/99' })
    expect(out).toContain('- [Architecture 🚀](#architecture)')
    expect(out).toContain('[!12](https://gitlab.example.com/group/app/-/merge_requests/12)')
    expect(out).toContain('[#45](https://gitlab.example.com/group/app/-/issues/45)')
    expect(out).toContain('[@alice](https://gitlab.example.com/@alice)'.replace('/@alice', '/alice'))
    expect(out).toContain('[`abc1234`](https://gitlab.example.com/group/app/-/commit/abc1234)')
    expect(out).toContain('`bug` `team::core`')
    expect(out).toContain('![shot](https://gitlab.example.com/group/app/uploads/abc/img.png)')
  })

  test('converts Bitbucket/Gitea ::: mermaid and admonition containers + hardBreaks option', () => {
    const input = [
      '::: mermaid',
      'graph TD; A-->B;',
      ':::',
      '',
      '::: warning Watch out',
      'First line',
      'Second line',
      ':::',
    ].join('\n')
    const out = formatForgeMarkdown(input, { forge: 'bitbucket', hardBreaks: true })
    expect(out).toContain('```mermaid\ngraph TD; A-->B;\n```')
    expect(out).toContain('> [!WARNING]\n> **Watch out**\n>\n> First line  \n> Second line')
  })
})

describe('mentions link only to real profiles', () => {
  const url = 'https://github.com/acme/api/pull/1'
  test('bot mentions and package scopes stay plain text', () => {
    for (const input of [
      'Thanks @dependabot[bot] for the bump.',
      'Thanks @my-ci-bot[bot], noted.',
      'Install @acme/pkg first.',
      'Install @my-org/pkg first.',
      'Seen by (@dependabot[bot]) and (@acme/pkg).',
    ]) {
      expect(formatForgeMarkdown(input, { url })).toBe(input)
    }
  })
  test('ordinary mentions still link, punctuation outside', () => {
    expect(formatForgeMarkdown('Hi @alice.', { url })).toBe('Hi [@alice](https://github.com/alice).')
    expect(formatForgeMarkdown('Hi @alice, and (@alice-smith)', { url })).toBe(
      'Hi [@alice](https://github.com/alice), and ([@alice-smith](https://github.com/alice-smith))',
    )
  })
  test('code, links, emails, and bare URLs are unchanged', () => {
    for (const input of [
      'mail alice@example.com now',
      'See https://example.com/@alice now',
      'Keep `@dependabot[bot]` and `@acme/pkg` as code.',
      '[@alice](https://example.com/alice) and [@dependabot[bot]](https://example.com/bot)',
      '```md\n@dependabot[bot] @acme/pkg\n```',
    ]) {
      expect(formatForgeMarkdown(input, { url })).toBe(input)
    }
  })
})

describe('commit references stand alone', () => {
  const url = 'https://github.com/acme/api/pull/1'
  test('UUIDs, filenames, paths, tags, ranges, and emails do not link', () => {
    const input = [
      'id 123e4567-e89b-12d3-a456-426614174000 and file deadbeef.png',
      'path abcdef01/index.ts and tag deadbeef-rc1',
      'range deadbeef..cafebabe and mail deadbeef@example.com',
      'windows abcdef01\\index.ts stays plain',
    ].join('\n')
    const out = formatForgeMarkdown(input, { url })
    expect(out).not.toContain('/commit/')
    expect(out).toContain('123e4567-e89b-12d3-a456-426614174000')
    expect(out).toContain('deadbeef.png')
  })
  test('standalone short and full references still link, sentence period aside', () => {
    const full = 'a'.repeat(0) + '0123456789abcdef0123456789abcdef01234567'
    const out = formatForgeMarkdown(`Fixed in abc1234. See (${full}), or "abc1234" next.`, { url })
    expect(out).toContain('[`abc1234`](https://github.com/acme/api/commit/abc1234).')
    expect(out).toContain(`([\`0123456\`](https://github.com/acme/api/commit/${full})),`)
    expect(out).toContain('"[`abc1234`](https://github.com/acme/api/commit/abc1234)"')
  })
})

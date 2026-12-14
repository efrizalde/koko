import { describe, expect, test } from 'bun:test'
import { githubSegments } from './segments.ts'

const ATTACHMENT = 'https://github.com/user-attachments/assets/a519dc07-d427-4203-ab12-f5d66c026c71'

describe('githubSegments', () => {
  test('text without images is one segment, comments removed', () => {
    expect(githubSegments('Hello <!-- template -->\n\n**world**')).toEqual([{ kind: 'text', text: 'Hello \n\n**world**' }])
  })

  test("GitHub's own HTML image becomes an image with its size", () => {
    const body = `It breaks here:\n\n<img width="512" height="687" alt="Image" src="${ATTACHMENT}" />\n\nThanks`
    expect(githubSegments(body)).toEqual([
      { kind: 'text', text: 'It breaks here:\n' },
      { kind: 'image', source: ATTACHMENT, alt: 'Image', width: 512, height: 687 },
      { kind: 'text', text: '\nThanks' },
    ])
  })

  test('Markdown images on their own lines, linked or not', () => {
    expect(githubSegments('![Shot](https://example.com/a.png)\n[![Badge](https://img.shields.io/x.svg)](https://ci)')).toEqual([
      { kind: 'image', source: 'https://example.com/a.png', alt: 'Shot' },
      { kind: 'image', source: 'https://img.shields.io/x.svg', alt: 'Badge', href: 'https://ci' },
    ])
  })

  test('a Markdown image inside a sentence stays in the text', () => {
    expect(githubSegments('Look ![x](https://e/a.png) here')).toEqual([{ kind: 'text', text: 'Look ![x](https://e/a.png) here' }])
  })

  test('the tags around an HTML image go with it; other HTML stays text', () => {
    const body = `<p align="center"><a href="${ATTACHMENT}"><img src='${ATTACHMENT}' alt="Logo" width=40%></a></p>\n<details><summary>Logs</summary>`
    expect(githubSegments(body)).toEqual([
      { kind: 'image', source: ATTACHMENT, alt: 'Logo', href: ATTACHMENT, widthPercent: 40, align: 'center' },
      { kind: 'text', text: '<details><summary>Logs</summary>' },
    ])
  })

  test('an HTML image inside a sentence is lifted out of it', () => {
    expect(githubSegments('Before <img src="https://e/a.png"> after')).toEqual([
      { kind: 'text', text: 'Before' },
      { kind: 'image', source: 'https://e/a.png', alt: '' },
      { kind: 'text', text: 'after' },
    ])
  })

  test('a picture keeps its fallback image; a tag over several lines reads as one', () => {
    const body = '<picture>\n<source media="(prefers-color-scheme: dark)" srcset="https://e/dark.png">\n<img\n  alt="Chart"\n  src="https://e/light.png?a=1&amp;b=2">\n</picture>'
    expect(githubSegments(body)).toEqual([{ kind: 'image', source: 'https://e/light.png?a=1&b=2', alt: 'Chart' }])
  })

  test('images in fenced code stay code', () => {
    const body = '```html\n<img src="https://e/a.png">\n![x](https://e/b.png)\n```'
    expect(githubSegments(body)).toEqual([{ kind: 'text', text: body }])
  })

  test('an image without a source is still an image, never shown as HTML', () => {
    expect(githubSegments('<img alt="Screenshot">')).toEqual([{ kind: 'image', source: '', alt: 'Screenshot' }])
  })

  test('HTML <video> tags and standalone video links emit video segments while fenced code stays text', () => {
    const body = [
      'Before',
      '',
      '<video src="https://github.com/user-attachments/assets/abc" poster="https://example.com/p.png" controls></video>',
      '',
      '<video controls>\n  <source src="https://example.com/clip.mp4" type="video/mp4">\n</video>',
      '',
      '[Watch demo](https://example.com/demo.webm)',
      '',
      '```html\n<video src="https://example.com/code.mp4"></video>\n```',
    ].join('\n')
    const segments = githubSegments(body)
    expect(segments.filter(s => s.kind === 'video')).toEqual([
      { kind: 'video', source: 'https://github.com/user-attachments/assets/abc', alt: 'Video', poster: 'https://example.com/p.png' },
      { kind: 'video', source: 'https://example.com/clip.mp4', alt: 'Video' },
      { kind: 'video', source: 'https://example.com/demo.webm', alt: 'Watch demo' },
    ])
    expect(segments.some(s => s.kind === 'text' && s.text.includes('code.mp4'))).toBe(true)
  })

  test('consecutive linked badges group into a horizontal badge row and reference images resolve', () => {
    const badges = '[![CI](https://img.shields.io/ci.svg)](https://ci) [![Cov](https://img.shields.io/cov.svg)](https://cov)\n\n![Shot][ref]\n\n[ref]: https://example.com/shot.png'
    expect(githubSegments(badges)).toEqual([
      {
        kind: 'badges',
        items: [
          { source: 'https://img.shields.io/ci.svg', alt: 'CI', href: 'https://ci' },
          { source: 'https://img.shields.io/cov.svg', alt: 'Cov', href: 'https://cov' },
        ],
      },
      { kind: 'image', source: 'https://example.com/shot.png', alt: 'Shot' },
      { kind: 'text', text: '\n[ref]: https://example.com/shot.png' },
    ])
  })
})

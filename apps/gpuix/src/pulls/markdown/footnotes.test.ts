import { describe, expect, test } from 'bun:test'
import { withoutFootnotes } from './footnotes.ts'

describe('withoutFootnotes', () => {
  test('references are omitted and definitions never appear', () => {
    const body = 'The retry budget holds[^1], and the race is real[^race].\n\n[^1]: Measured on the fixture.\n[^race]: A late resolve can win.'
    expect(withoutFootnotes(body)).toBe('The retry budget holds, and the race is real.\n')
  })

  test('a definition with an indented continuation goes with it', () => {
    const body = 'Text[^1].\n\n[^1]: First line.\n    Second line of the note.\n\n    A second paragraph.\n\nAfter.'
    expect(withoutFootnotes(body)).toBe('Text.\n\nAfter.')
  })

  test('comments without footnotes are unchanged', () => {
    const body = 'Plain **text** with a [link](https://example.com) and `code`.\n\n- one\n- two'
    expect(withoutFootnotes(body)).toBe(body)
  })

  test('footnote syntax inside fenced code stays code', () => {
    const body = 'Example:\n\n```md\nText[^1].\n\n[^1]: Not a real note.\n```\n\nDone[^2].\n\n[^2]: Real note.'
    expect(withoutFootnotes(body)).toBe('Example:\n\n```md\nText[^1].\n\n[^1]: Not a real note.\n```\n\nDone.\n')
  })

  test('references inside inline code spans stay', () => {
    expect(withoutFootnotes('Write `[^1]` literally[^1].')).toBe('Write `[^1]` literally.')
  })

  test('a reference used as link text or image alt stays', () => {
    expect(withoutFootnotes('See [^1](https://example.com) and ![^2](https://example.com/x.png).')).toBe('See [^1](https://example.com) and ![^2](https://example.com/x.png).')
  })

  test('definitions inside a blockquote are removed', () => {
    const body = '> Quoted text[^1].\n>\n> [^1]: Quoted note.\n\nOutside.'
    expect(withoutFootnotes(body)).toBe('> Quoted text.\n>\nOutside.')
  })

  test('a dangling reference with no definition is omitted', () => {
    expect(withoutFootnotes('Still true[^gone].')).toBe('Still true.')
  })

  test('an escaped bracket is literal text, not a footnote', () => {
    expect(withoutFootnotes('Write \\[^1] literally[^1].')).toBe('Write \\[^1] literally.')
    expect(withoutFootnotes('\\[^1]: Not a note.')).toBe('\\[^1]: Not a note.')
    // A double backslash is a literal backslash, so the reference after it is real.
    expect(withoutFootnotes('A backslash \\\\[^1] ends.')).toBe('A backslash \\\\ ends.')
    // An escaped bang is literal too, so the reference after it is not image alt text.
    expect(withoutFootnotes('Bang \\![^1] done.')).toBe('Bang \\! done.')
  })
})

import { describe, expect, test } from 'bun:test'
import { spaceEditorSpoken } from './spaceEditorSpoken.ts'

describe('spaceEditorSpoken', () => {
  test('idle stays silent', () => {
    expect(spaceEditorSpoken({ error: '', action: null })).toBe('')
    expect(spaceEditorSpoken({ error: '  ', action: null })).toBe('')
  })

  test('upload and save actions speak by their pinned names', () => {
    expect(spaceEditorSpoken({ error: '', action: { kind: 'uploading', name: 'logo.png' } })).toBe('Uploading logo.png.')
    expect(spaceEditorSpoken({ error: '', action: { kind: 'uploaded', name: 'logo.png' } })).toBe('logo.png uploaded.')
    expect(spaceEditorSpoken({ error: '', action: { kind: 'creating', name: 'Work' } })).toBe('Creating the Work space.')
    expect(spaceEditorSpoken({ error: '', action: { kind: 'saving', name: 'Work' } })).toBe('Saving the Work space.')
  })

  test('the rendered error speaks word for word ahead of a settled upload', () => {
    const error = 'Use a PNG, JPEG or WebP image up to 2 MB.'
    expect(spaceEditorSpoken({ error, action: { kind: 'uploaded', name: 'logo.png' } })).toBe(error)
  })
})

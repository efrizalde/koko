import { expect, test } from 'bun:test'
import { inlinePreviews, tokenSegments } from './InlineTokens.tsx'
import { buildStructuredTextParts } from '../../../../packages/koko-client/src/composerTokens.ts'
import type { ContentPart } from '../../../../packages/koko-client/src/types.ts'

test('a pasted-text attachment draws its @pastedN chip in place and carries the preview target', () => {
  const part: ContentPart = { type: 'attachment', asset_id: 'a1' as never, name: 'pasted-text.txt', media_type: 'text/plain', size: 4000 }
  const parts: ContentPart[] = [{ type: 'text', text: 'look at @pasted1' }, part, { type: 'text', text: ' then done' }]
  expect([...inlinePreviews(tokenSegments(parts)).files]).toEqual(['a1'])
  expect(inlinePreviews(tokenSegments([part])).files.size).toBe(0)
  expect(inlinePreviews(tokenSegments([{ type: 'text', text: '@file1' }, part])).files.size).toBe(1)
  expect(tokenSegments(parts)).toEqual([
    { text: 'look at ' },
    { token: '@pasted1', kind: 'attachment', label: 'pasted1', attachment: { assetId: 'a1', name: 'pasted-text.txt', size: 4000 } },
    { text: ' then done' },
  ])
})

test('mixed references send one upload each at first use and repeat the same preview at later positions', () => {
  const refs = ['image1', 'pasted2', 'file1', 'pasted1'].map(label => ({
    token: '@' + label,
    part: { type: 'attachment' as const, asset_id: label as never, name: label === 'image1' ? 'shot.png' : 'log.txt', media_type: label === 'image1' ? 'image/png' : 'text/plain', size: 20 },
  }))
  const prompt = 'compare (@pasted1) with @pasted2 and @image1, see @file1 then @image1 @pasted1'
  const parts = buildStructuredTextParts(prompt, new Set(), [], [], refs)
  expect(parts.flatMap(p => p.type === 'attachment' ? [p.asset_id] : [])).toEqual(['pasted1', 'pasted2', 'image1', 'file1'])
  const opened: ContentPart[] = []
  const segments = tokenSegments(parts, p => opened.push(p))!
  expect(inlinePreviews(segments).cards.map(card => card.label)).toEqual(['pasted1', 'pasted2', 'image1', 'file1'])
  expect([...inlinePreviews(segments).images]).toEqual([refs[0]!.part])
  expect([...inlinePreviews(segments).files]).toEqual(['pasted1', 'pasted2', 'file1'])
  expect(inlinePreviews(null).images.size).toBe(0)
  const chips = segments.filter(s => 'token' in s)
  expect(chips.map(s => s.token)).toEqual(['@pasted1', '@pasted2', '@image1', '@file1', '@image1', '@pasted1'])
  expect(chips[5]!.attachment).toEqual(chips[0]!.attachment)
  chips[2]!.open!()
  chips[4]!.open!()
  expect(opened).toEqual([refs[0]!.part, refs[0]!.part])
  expect(segments.map(s => 'text' in s ? s.text : s.token).join('')).toBe(prompt)
})

test('a binary file gets a single named card without a text preview', () => {
  const file: ContentPart = { type: 'attachment', asset_id: 'binary' as never, name: 'bundle.zip', media_type: 'application/zip', size: 40 }
  const result = inlinePreviews(tokenSegments([{ type: 'text', text: '@file1' }, file, { type: 'text', text: ' and @file1' }]))
  expect(result.cards).toHaveLength(1)
  expect(result.cards[0]?.filePart?.name).toBe('bundle.zip')
  expect(result.cards[0]?.attachment).toBeUndefined()
  expect(result.files.has('binary')).toBe(true)
})

test('unbound labels stay literal and repeated tokens inside code stay literal', () => {
  expect(tokenSegments([{ type: 'text', text: 'example @image1' }])).toBeNull()
  const segments = tokenSegments([{ type: 'text', text: 'see @image1' }, { type: 'image', media_type: 'image/png', data: 'AAAA' }, { type: 'text', text: '\n~~~\n@image1\n~~~\n@image1' }])
  expect(segments?.filter(s => 'token' in s)).toHaveLength(2)
})

test('pdf attachment and media parts carry pdf preview metadata instead of image previews', () => {
  const pdfAttachment: ContentPart = { type: 'attachment', asset_id: 'pdf1' as never, name: 'spec.pdf', media_type: 'application/pdf', size: 1200 }
  const attSegments = tokenSegments([{ type: 'text', text: 'read @file1' }, pdfAttachment])
  expect(attSegments).toEqual([
    { text: 'read ' },
    { token: '@file1', kind: 'attachment', label: 'file1', attachment: { assetId: 'pdf1', name: 'spec.pdf', size: 1200, pdf: true } },
  ])

  const pdfMedia: ContentPart = { type: 'media', media: { hash: 'hpdf' as never, mime: 'application/pdf; charset=binary', bytes: 2048 } } as unknown as ContentPart
  const mediaSegments = tokenSegments([{ type: 'text', text: 'see @file1' }, pdfMedia])
  expect(mediaSegments).toEqual([
    { text: 'see ' },
    { token: '@file1', kind: 'attachment', label: 'file1', attachment: { assetId: 'hpdf', name: 'Document.pdf', size: 0, pdf: true } },
  ])

  const imgMedia: ContentPart = { type: 'media', media: { hash: 'himg' as never, mime: 'image/png', bytes: 2048 } } as unknown as ContentPart
  const opened: ContentPart[] = []
  const imgSegments = tokenSegments([{ type: 'text', text: 'look @image1' }, imgMedia], p => opened.push(p))!
  const imgCard = inlinePreviews(imgSegments).cards[0]
  expect(imgCard?.imagePart).toBe(imgMedia)
  expect(imgCard?.attachment).toBeUndefined()
})

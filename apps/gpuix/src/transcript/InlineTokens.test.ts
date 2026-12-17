import { expect, test } from 'bun:test'
import { inlinePasteIds, tokenSegments } from './InlineTokens.tsx'
import type { ContentPart } from '../../../../packages/koko-client/src/types.ts'

test('a pasted-text attachment draws its @pastedN chip in place and carries the preview target', () => {
  const part: ContentPart = { type: 'attachment', asset_id: 'a1' as never, name: 'pasted-text.txt', media_type: 'text/plain', size: 4000 }
  const parts: ContentPart[] = [{ type: 'text', text: 'look at @pasted1' }, part, { type: 'text', text: ' then done' }]
  expect([...inlinePasteIds(tokenSegments(parts))]).toEqual(['a1'])
  expect(inlinePasteIds(tokenSegments([part])).size).toBe(0)
  expect(inlinePasteIds(tokenSegments([{ type: 'text', text: '@file1' }, part])).size).toBe(0)
  expect(tokenSegments(parts)).toEqual([
    { text: 'look at ' },
    { token: '@pasted1', kind: 'attachment', label: 'pasted1', attachment: { assetId: 'a1', name: 'pasted-text.txt', size: 4000 } },
    { text: ' then done' },
  ])
})

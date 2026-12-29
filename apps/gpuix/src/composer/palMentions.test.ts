import { expect, test } from 'bun:test'
import { MENTION_FILTER_LABEL, MENTION_KINDS, parseMentionQuery } from '../shared/views/composerMentions.ts'
import { inlineTokenLabel, mentionTokenKind } from '../shared/lib/inlineTokenLabel.ts'
import { palMentionPart, parseKokoMention } from '../../../../packages/koko-client/src/userInput.ts'
import { buildStructuredTextParts, createComposerMentionReference, extractPalMentions } from '../../../../packages/koko-client/src/composerTokens.ts'
import { rankMentionPals, supportsThreadPalMentions } from '../../../../packages/koko-client/src/pals.ts'
import { FEATURE_THREAD_PAL_MENTIONS, type Pal } from '../../../../packages/koko-client/src/types.ts'
import { tokenIcon } from './token-icons.ts'

function pal(id: string, name: string, description = '', overrides: Partial<Pal> = {}): Pal {
  const at = '2026-10-25T10:00:00.000Z'
  return {
    id,
    version: 1,
    status: 'active',
    built_in: false,
    pinned: false,
    hidden: false,
    created_at: at,
    updated_at: at,
    last_activity_at: at,
    thread_ids: [],
    consultation_thread_ids: [],
    profile: {
      name,
      description,
      avatar: { kind: 'emoji', emoji: 'P' },
      hue: 120,
      soul: '',
      user_context: '',
      system_prompt: '',
      capabilities: { model: 'claude-sonnet-4-5', tools: [] },
    },
    ...overrides,
  } as unknown as Pal
}

test('mention picker defines Pals first after All and supports @pal: / @pals: prefixes', () => {
  expect(MENTION_KINDS[0]).toBe('pal')
  expect(MENTION_FILTER_LABEL.pal).toBe('Pals')
  expect(parseMentionQuery('pal:rev')).toEqual({ kind: 'pal', prefixLength: 4, term: 'rev' })
  expect(parseMentionQuery('pals:plan')).toEqual({ kind: 'pal', prefixLength: 5, term: 'plan' })
})

test('inline token helpers recognize Pal mentions and unwrap quoted labels', () => {
  const part = palMentionPart({ id: 'pal-1', name: 'Code Reviewer' })
  expect(parseKokoMention(part.path)).toEqual({ kind: 'pal', id: 'pal-1' })
  expect(mentionTokenKind(part.path)).toBe('pal')
  const ref = createComposerMentionReference(part, [])
  expect(inlineTokenLabel('pal', ref.token)).toBe('Code Reviewer')
  expect(tokenIcon('pal', ref.token).length).toBeGreaterThan(0)
})

test('capability gating and MRU ranking work for Pal mentions', () => {
  expect(supportsThreadPalMentions([])).toBe(false)
  expect(supportsThreadPalMentions([FEATURE_THREAD_PAL_MENTIONS])).toBe(true)

  const a = pal('p-a', 'Alpha Reviewer', 'Reviews code')
  const b = pal('p-b', 'Beta Reviewer', 'Reviews code')
  const inactive = pal('p-c', 'Charlie Reviewer', 'Reviews code', { status: 'paused' })
  const hidden = pal('p-d', 'Delta Reviewer', 'Reviews code', { hidden: true })

  // Without a query, hidden and paused Pals stay out; recent Pal ranks first on ties.
  expect(rankMentionPals([a, b, inactive, hidden], '', ['p-b']).map((p) => p.id)).toEqual(['p-b', 'p-a'])
  // Equal match score ("reviewer") boosts the recently mentioned Pal.
  expect(rankMentionPals([a, b, inactive, hidden], 'reviewer', ['p-b']).map((p) => p.id)).toEqual(['p-b', 'p-a', 'p-d'])
})

test('structured extraction includes picked Pals and ignores plain @Name text', () => {
  const reviewer = palMentionPart({ id: 'p-1', name: 'Reviewer' })
  const ref = createComposerMentionReference(reviewer, [])
  const parts = buildStructuredTextParts(
    `Ask ${ref.token} and ignore @Reviewer`,
    new Set(),
    [],
    [],
    [],
    [ref],
  )
  expect(extractPalMentions(parts)).toEqual([{ pal_id: 'p-1', display_name: 'Reviewer' }])
  expect(extractPalMentions(buildStructuredTextParts('Plain @Reviewer only', new Set(), []))).toEqual([])
})

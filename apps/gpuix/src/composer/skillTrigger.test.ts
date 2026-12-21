import { describe, expect, test } from 'bun:test'
import { skillTriggerAt } from '../../../../packages/koko-client/src/composerTokens.ts'

// The desktop skill completion reads its `$` trigger through this shared
// helper; the price cases must stay prose here exactly as on mobile.
describe('desktop $ skill trigger', () => {
  test('prices never open the skill list', () => {
    for (const text of ['$20/month', '$5-10', '$3/1M', '$5"', '$5*', "$5'", '$2bn', '$20', '$1,000', '$5.99', '$10-$20', 'costs $20/month'])
      expect(skillTriggerAt(text, text.length)).toBeNull()
  })

  test('opens after full-width punctuation and opening brackets, bracketed prices stay closed', () => {
    for (const text of ['你好，$review', '你好。$review', '（$review', '($review'])
      expect(skillTriggerAt(text, text.length)).toEqual({ start: text.indexOf('$'), query: 'review' })
    for (const text of ['($20', '（$20', '$review，', '，$review。'])
      expect(skillTriggerAt(text, text.length)).toBeNull()
  })

  test('a bare dollar opens the full list and letter-led names filter', () => {
    expect(skillTriggerAt('$', 1)).toEqual({ start: 0, query: '' })
    expect(skillTriggerAt('$review', 7)).toEqual({ start: 0, query: 'review' })
    expect(skillTriggerAt('use $my-skill_2 then', 15)).toEqual({ start: 4, query: 'my-skill_2' })
  })
})

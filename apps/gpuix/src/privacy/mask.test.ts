import { describe, expect, test } from 'bun:test'
import { MASK, maskSensitiveText, sensitiveRanges } from './mask.ts'

// A fake key, built from characters so no scanner mistakes this file for a leak.
const rand = (length: number, seed = 3) => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let x = seed, out = ''
  for (let i = 0; i < length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out += alphabet[(x >> 8) % alphabet.length] }
  return out
}
const KEY = `sk-proj-${rand(48)}`

describe('maskSensitiveText', () => {
  test('masks a detected key and keeps the surrounding words', () => {
    expect(maskSensitiveText(`use ${KEY} please`)).toBe(`use ${MASK} please`)
  })
  test('keeps an assignment name visible and masks only its value', () => {
    const masked = maskSensitiveText(`OPENAI_API_KEY=${KEY}`)
    expect(masked).toBe(`OPENAI_API_KEY=${MASK}`)
  })
  test('masks emails', () => {
    expect(maskSensitiveText('signed in as person@example.com today')).toBe(`signed in as ${MASK} today`)
  })
  test('masks a pairing code the text names as one, not bare digits', () => {
    expect(maskSensitiveText('your pairing code is 123 456 now')).toBe(`your pairing code is ${MASK} now`)
    expect(maskSensitiveText('order 123456 shipped')).toBe('order 123456 shipped')
  })
  test('masks guest link parameters but keeps the link readable', () => {
    expect(maskSensitiveText('join https://example.test/join?code=abc123def456&x=1')).toBe(`join https://example.test/join?code=${MASK}&x=1`)
  })
  test('masks a key split across lines', () => {
    const split = KEY.slice(0, 24) + '\n' + KEY.slice(24)
    expect(maskSensitiveText(`key:\n${split}\ndone`)).toBe(`key:\n${MASK}\ndone`)
  })
  test('leaves ordinary text, SHAs, and placeholders alone', () => {
    const text = 'commit 0123456789abcdef0123456789abcdef01234567 and postgres://user:password@localhost/db'
    expect(maskSensitiveText(text)).toBe(text)
    expect(sensitiveRanges('hello world')).toEqual([])
  })
  test('ranges are ordered and merged', () => {
    const ranges = sensitiveRanges(`${KEY} person@example.com`)
    expect(ranges).toHaveLength(2)
    expect(ranges[0]!.start).toBeLessThan(ranges[1]!.start)
  })
})

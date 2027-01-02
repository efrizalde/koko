import { describe, expect, test } from 'bun:test'
import { attemptCopy } from './copyText.ts'

describe('copying text to the clipboard', () => {
  test('a landed write reports success and stays quiet', async () => {
    const written: string[] = []
    const reported: unknown[] = []
    const ok = await attemptCopy(async (text) => { written.push(text) }, 'pairing link', (error) => { reported.push(error) })
    expect(ok).toBe(true)
    expect(written).toEqual(['pairing link'])
    expect(reported).toEqual([])
  })

  test('a failed write reports the failure once and never claims success', async () => {
    const failure = new Error('Copying needs wl-copy. Install it, then try again.')
    const reported: unknown[] = []
    const ok = await attemptCopy(async () => { throw failure }, 'pairing link', (error) => { reported.push(error) })
    expect(ok).toBe(false)
    expect(reported).toEqual([failure])
  })
})

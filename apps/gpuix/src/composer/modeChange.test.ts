import { describe, expect, test } from 'bun:test'
import { runModeChange } from './modeChange.ts'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('composer mode change', () => {
  test('a failed retry is reported again, with its own retry', async () => {
    const reports: { error: unknown; retry: () => void }[] = []
    let calls = 0
    runModeChange(
      async () => { calls++; throw new Error(`refused ${calls}`) },
      (error, retry) => reports.push({ error, retry }),
    )
    await settle()
    expect(reports).toHaveLength(1)
    expect((reports[0].error as Error).message).toBe('refused 1')

    reports[0].retry()
    await settle()
    expect(calls).toBe(2)
    expect(reports).toHaveLength(2)
    expect((reports[1].error as Error).message).toBe('refused 2')
  })

  test('a retry that lands reports nothing more', async () => {
    const reports: { retry: () => void }[] = []
    let calls = 0
    runModeChange(
      async () => { calls++; if (calls === 1) throw new Error('refused') },
      (_error, retry) => reports.push({ retry }),
    )
    await settle()
    expect(reports).toHaveLength(1)
    reports[0].retry()
    await settle()
    expect(calls).toBe(2)
    expect(reports).toHaveLength(1)
  })

  test('a change that lands first time reports nothing', async () => {
    let reported = 0
    runModeChange(async () => {}, () => { reported++ })
    await settle()
    expect(reported).toBe(0)
  })
})

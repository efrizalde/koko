import { describe, expect, test } from 'bun:test'
import { runLiveStop } from './stop.ts'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('live view stop', () => {
  test('a failed stop says so, puts the label back, and its retry can fail loudly too', async () => {
    const stopping: boolean[] = []
    const reports: { error: unknown; retry: () => void }[] = []
    let calls = 0
    runLiveStop(
      async () => { calls++; throw new Error(`refused ${calls}`) },
      (value) => stopping.push(value),
      (error, retry) => reports.push({ error, retry }),
    )
    await settle()
    expect(stopping).toEqual([true, false])
    expect(reports).toHaveLength(1)
    expect((reports[0].error as Error).message).toBe('refused 1')

    reports[0].retry()
    await settle()
    expect(calls).toBe(2)
    expect(stopping).toEqual([true, false, true, false])
    expect(reports).toHaveLength(2)
    expect((reports[1].error as Error).message).toBe('refused 2')
  })

  test('a retry that lands reports nothing more', async () => {
    const reports: { retry: () => void }[] = []
    let calls = 0
    runLiveStop(
      async () => { calls++; if (calls === 1) throw new Error('refused') },
      () => {},
      (_error, retry) => reports.push({ retry }),
    )
    await settle()
    expect(reports).toHaveLength(1)
    reports[0].retry()
    await settle()
    expect(calls).toBe(2)
    expect(reports).toHaveLength(1)
  })

  test('a stop that lands first time reports nothing', async () => {
    const stopping: boolean[] = []
    let reported = 0
    runLiveStop(async () => {}, (value) => stopping.push(value), () => { reported++ })
    await settle()
    expect(stopping).toEqual([true])
    expect(reported).toBe(0)
  })
})

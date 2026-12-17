import { describe, expect, test } from 'bun:test'
import { createProviderFollowUp, followProviderRefresh } from './providerFollowUp.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('followProviderRefresh', () => {
  test('a seeded answer schedules one re-read, however many surfaces saw it', async () => {
    const state = createProviderFollowUp()
    let reloads = 0
    const reload = () => { reloads += 1 }
    followProviderRefresh(state, true, reload, 5)
    followProviderRefresh(state, true, reload, 5)
    followProviderRefresh(state, true, reload, 5)
    await sleep(30)
    expect(reloads).toBe(1)
    expect(state.attempts).toBe(1)
  })

  test('a fresh answer resets the count and cancels a pending re-read', async () => {
    const state = createProviderFollowUp()
    let reloads = 0
    const reload = () => { reloads += 1 }
    followProviderRefresh(state, true, reload, 5)
    followProviderRefresh(state, false, reload, 5)
    await sleep(30)
    expect(reloads).toBe(0)
    expect(state.attempts).toBe(0)
    // An older daemon never marks refreshing: same reset, no re-read.
    followProviderRefresh(state, undefined, reload, 5)
    await sleep(30)
    expect(reloads).toBe(0)
  })

  test('re-reads stop at the bound instead of polling for the life of the app', async () => {
    const state = createProviderFollowUp()
    let reloads = 0
    const reload = () => {
      reloads += 1
      followProviderRefresh(state, true, reload, 1, 3)
    }
    followProviderRefresh(state, true, reload, 1, 3)
    await sleep(50)
    expect(reloads).toBe(3)
    expect(state.attempts).toBe(3)
  })
})

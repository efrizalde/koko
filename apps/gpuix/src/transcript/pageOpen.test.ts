import { describe, expect, test } from 'bun:test'
import { BROWSER_HANDOFF_FEATURE } from '../../../../packages/koko-client/src/types.ts'
import { openPage } from './pageOpen.ts'

/** A daemon that records its calls; `handoff` answers `browser.handoff`. */
function daemon(features: string[], handoff?: () => Promise<unknown>) {
  const calls: string[] = []
  const client = {
    info: { features },
    call: async (method: string) => {
      calls.push(method)
      if (method === 'browser.handoff') return handoff ? handoff() : { url: 'https://caught.test/page', expires_at: '' }
      return {}
    },
  }
  return { calls, client: client as never }
}

const callback = { id: 'r1', url: 'https://dash.cloudflare.com/oauth?redirect_uri=http%3A%2F%2Flocalhost%3A8976%2Fcb&state=s', callback: { port: 8976, path: '/cb' } }

describe('Open on a page row', () => {
  test('a page that comes back to the other machine is caught here first, then opened, then marked opened there', async () => {
    const own = daemon([BROWSER_HANDOFF_FEATURE])
    const theirs = daemon([BROWSER_HANDOFF_FEATURE])
    const order: string[] = []
    const fallback = await openPage('t1', callback, { own: own.client, theirs: theirs.client, machineId: 'fedora', here: 'Mac', open: async (url) => { order.push(`open ${url}`, ...own.calls) } })
    expect(fallback).toBeNull()
    expect(order).toEqual(['open https://caught.test/page', 'browser.handoff'])
    expect(theirs.calls).toEqual(['threads.browser.resolve'])
  })

  test('without the handoff on both sides, or with the port taken here, the page still opens and asks for the address', async () => {
    const opened: string[] = []
    const open = async (url: string) => { opened.push(url) }
    const older = daemon([])
    expect(await openPage('t1', callback, { own: daemon([BROWSER_HANDOFF_FEATURE]).client, theirs: older.client, machineId: 'fedora', here: 'Mac', open })).toBe('unreachable')
    const busy = daemon([BROWSER_HANDOFF_FEATURE], async () => { throw new Error('Port 8976 is in use on this computer') })
    expect(await openPage('t1', callback, { own: busy.client, theirs: daemon([BROWSER_HANDOFF_FEATURE]).client, machineId: 'fedora', here: 'Mac', open })).toBe('busy')
    expect(opened).toEqual([callback.url, callback.url])
  })

  test("this computer's own thread opens the page directly: its redirect comes back by itself", async () => {
    const own = daemon([BROWSER_HANDOFF_FEATURE])
    const opened: string[] = []
    expect(await openPage('t1', callback, { own: own.client, theirs: own.client, machineId: undefined, here: 'Mac', open: async (url) => { opened.push(url) } })).toBeNull()
    expect(opened).toEqual([callback.url])
    expect(own.calls).toEqual(['threads.browser.resolve'])
  })
})

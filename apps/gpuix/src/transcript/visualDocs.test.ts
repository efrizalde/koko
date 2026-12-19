import { afterAll, expect, mock, test } from 'bun:test'

// The document store with a fake native host and daemon client: placements, tickets and revocations are recorded,
// so retention, expiry and the document cap can be checked without a window.
const destroyed: string[] = []
const hidden: string[] = []
const revoked: string[] = []
let tickets = 0

// Copy the exports: the module namespaces have live bindings that mock.module replaces. Other test files share
// this process, so each mock spreads the real module and is handed back in afterAll.
const realWebview = { ...await import('../native/webview.ts') }
const realState = { ...await import('../state.ts') }
const realEnvironment = { ...await import('../shell/environment.ts') }
const realBrowser = { ...await import('../preview/browser.ts') }
mock.module('../native/webview.ts', () => ({
  ...realWebview,
  webHost: {
    available: true,
    subscribe: () => () => {},
    create: () => 1,
    hide: (id: string) => { hidden.push(id) },
    destroy: (id: string) => { destroyed.push(id) },
    theme: () => {},
    present: () => {},
    snapshot: () => {},
  },
}))
mock.module('../state.ts', () => ({
  ...realState,
  threadClient: () => ({
    call: (method: string, params: { ticket?: string }) => {
      if (method === 'threads.visuals.revoke') { revoked.push(params.ticket ?? ''); return Promise.resolve({}) }
      return Promise.resolve({ ticket: `ticket-${++tickets}` })
    },
    openPage: () => Promise.resolve({ url: 'http://127.0.0.1/page', close: () => {} }),
  }),
}))
mock.module('../shell/environment.ts', () => ({ ...realEnvironment, activeEnvironment: () => 'local' }))
mock.module('../preview/browser.ts', () => ({ ...realBrowser, launchBrowser: () => Promise.resolve(), launchPage: () => Promise.resolve() }))

const { claimDoc, docState, liveDocCount, markDocReady, mcpDocId, releaseDoc, MAX_DOCS } = await import('./visualDocs.ts')
afterAll(() => {
  mock.module('../native/webview.ts', () => realWebview)
  mock.module('../state.ts', () => realState)
  mock.module('../shell/environment.ts', () => realEnvironment)
  mock.module('../preview/browser.ts', () => realBrowser)
})
const theme = { appearance: 'dark', variables: {} } as never
const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const appSource = (toolCallId: string) => ({ kind: 'mcp' as const, toolCallId, allow: '' })

test('scrolling away and back within the grace period keeps the same ready document', async () => {
  const id = mcpDocId('thread-a', 'call-a')
  claimDoc('thread-a', 'app-a', 'inline', theme, appSource('call-a'))
  await tick(0)
  markDocReady(id)
  let gone = 0
  releaseDoc(id, 'inline', { graceMs: 40, onGone: () => { gone++ } })
  expect(hidden).toContain(id)
  expect(docState(id)).toEqual({ owner: null, ready: true, error: '' })
  await tick(10)
  // Back on screen before expiry: the same document, still ready, no reload and no teardown signal.
  claimDoc('thread-a', 'app-a', 'inline', theme, appSource('call-a'))
  await tick(50)
  expect(gone).toBe(0)
  expect(destroyed).not.toContain(id)
  expect(docState(id)?.ready).toBe(true)
  releaseDoc(id, 'inline', { graceMs: 1, onGone: () => { gone++ } })
  await tick(10)
  expect(gone).toBe(1)
})

test('expiry destroys the document, revokes its ticket and tells the host once', async () => {
  const id = mcpDocId('thread-b', 'call-b')
  claimDoc('thread-b', 'app-b', 'inline', theme, appSource('call-b'))
  await tick(0)
  const ticket = `ticket-${tickets}`
  let gone = 0
  releaseDoc(id, 'inline', { graceMs: 5, onGone: () => { gone++ } })
  await tick(20)
  expect(gone).toBe(1)
  expect(docState(id)).toBeNull()
  expect(destroyed).toContain(id)
  expect(revoked).toContain(ticket)
})

test('retained apps count against the cap and the least recently used one is evicted before any live figure', async () => {
  // One live figure plus retained apps filling the rest of the budget.
  claimDoc('thread-c', 'visual-live', 'inline', theme)
  const retained: string[] = []
  const gone: string[] = []
  for (let i = 0; liveDocCount() < MAX_DOCS; i++) {
    const call = `call-c${i}`
    const id = mcpDocId('thread-c', call)
    claimDoc('thread-c', `app-c${i}`, 'inline', theme, appSource(call))
    await tick(1)
    releaseDoc(id, 'inline', { graceMs: 60_000, onGone: () => { gone.push(id) } })
    retained.push(id)
  }
  expect(liveDocCount()).toBe(MAX_DOCS)
  // Opening one more figure retires the least recently used retained app, not the live visual.
  claimDoc('thread-c', 'visual-new', 'inline', theme)
  expect(gone).toEqual([retained[0]])
  expect(docState(retained[0]!)).toBeNull()
  expect(docState('visual:thread-c:visual-live')?.owner).toBe('inline')
  expect(liveDocCount()).toBe(MAX_DOCS)
  // And the next opening takes the next retained app in turn.
  claimDoc('thread-c', 'visual-newer', 'inline', theme)
  expect(gone).toEqual([retained[0], retained[1]])
  expect(docState('visual:thread-c:visual-live')?.owner).toBe('inline')
})

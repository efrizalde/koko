import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

const { ThreadPeek } = await import('./ThreadPeek.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

function harness() {
  const children = new Map<number, number[]>()
  const custom = new Map<number, Record<string, any>>()
  const types = new Map<number, string>()
  const words = new Map<number, string>()
  let rootId = 0
  const detach = (id: number) => {
    for (const list of children.values()) {
      const at = list.indexOf(id)
      if (at >= 0) list.splice(at, 1)
    }
  }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') {
          children.set(id, [])
          custom.set(id, {})
          types.set(id, a)
        } else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'setText') words.set(id, String(a ?? ''))
        else if (op === 'appendChild') {
          detach(a)
          children.get(id)!.push(a)
        } else if (op === 'insertBefore') {
          detach(a)
          const list = children.get(id)!
          const at = list.indexOf(b)
          list.splice(at < 0 ? list.length : at, 0, a)
        } else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') {
          detach(id)
          gone.push(id)
        } else if (op === 'setRoot') rootId = id
      }
      return gone
    },
    getWindowSize: () => ({ width: 800, height: 600 }),
    getElementBounds: () => ({ x: 20, y: 50, width: 240, height: 46 }),
    focusElement() {},
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    addLayoutObserver: () => 1,
    removeLayoutObserver() {},
    isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer as any)
  const walk = (id: number, out: number[] = []): number[] => {
    out.push(id)
    for (const child of children.get(id) ?? []) walk(child, out)
    return out
  }
  const find = (id: string) => walk(rootId).find((n) => custom.get(n)?.testId === id)
  const textOf = (id: number): string[] => [
    ...(words.has(id) ? [words.get(id)!] : []),
    ...(children.get(id) ?? []).flatMap(textOf),
  ]
  return {
    render(node: ReactNode) {
      flushSync(() => root.render(node))
    },
    find,
    textOf,
    rootId: () => rootId,
    close() {
      flushSync(() => root.render(null))
    },
  }
}

test('ThreadPeek mounts on instant focus and renders full title, recap, and metadata', () => {
  const h = harness()
  try {
    h.render(
      <ThemeProvider>
        <div style={{ display: 'flex', position: 'relative' }}>
          <ThreadPeek
            active
            instant
            title="Revamp order complaint flow for EGP gadget"
            fullStatus="Done · No file changes · 2m 05s"
            statusTone="done"
            showProject
            projectName="toco-app-v2"
            branch="feat/egp-claim"
            machineName="mac-studio"
            hasDraft
            compareLabel="Claude 4.6"
            tags={['v2', 'egp']}
            mentionCount={2}
            testId="thread-peek-t1"
          />
        </div>
      </ThemeProvider>,
    )
    const peek = h.find('thread-peek-t1')
    expect(peek).toBeDefined()
    const words = h.textOf(peek!)
    expect(words).toContain('Revamp order complaint flow for EGP gadget')
    expect(words).toContain('Done · No file changes · 2m 05s')
    expect(words).toContain('toco-app-v2')
    expect(words).toContain('feat/egp-claim')
    expect(words).toContain('mac-studio')
    expect(words).toContain('Unsent reply')
    expect(words).toContain('Claude 4.6')
    expect(words).toContain('2 unseen mentions')
    expect(words).toContain('v2')
    expect(words).toContain('egp')
  } finally {
    h.close()
  }
})

test('ThreadPeek waits for dwell delay before opening on pointer hover', async () => {
  const h = harness()
  try {
    h.render(
      <ThemeProvider>
        <div style={{ display: 'flex', position: 'relative' }}>
          <ThreadPeek
            active
            title="Revamp order complaint flow"
            fullStatus="Done · No file changes"
            statusTone="done"
            showProject
            projectName="toco-app-v2"
            hasDraft={false}
            tags={[]}
            mentionCount={0}
            testId="thread-peek-hover"
          />
        </div>
      </ThemeProvider>,
    )
    expect(h.find('thread-peek-hover')).toBeUndefined()
    await new Promise((r) => setTimeout(r, 420))
    expect(h.find('thread-peek-hover')).toBeDefined()
  } finally {
    h.close()
  }
})

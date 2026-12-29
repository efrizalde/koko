import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { ThemeProvider } from '../ui.tsx'
import { resetRowState } from './store.ts'
import { ToolPreviewBody } from './ToolPreviewBody.tsx'
import type { ToolPreview } from '../../../../packages/koko-client/src/toolPreviewTypes.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

test('structured results paint their key information in the GPUIX tree', () => {
  const cases: [ToolPreview, string][] = [
    [{ kind: 'command', command: 'echo hello', exitCode: 0, durationMs: 14, text: 'hello' }, '14 ms'],
    [{ kind: 'tests', passed: 3, failed: 1, failures: ['bad assertion'], text: '' }, '1 failed'],
    [{ kind: 'gitStatus', branch: 'main', files: [{ path: 'entry.ts', status: ' M' }] }, 'entry.ts'],
    [{ kind: 'gitLog', commits: [{ hash: 'abc1234', message: 'Fix scrolling' }] }, 'Fix scrolling'],
    [{ kind: 'search', groups: [{ path: 'a.ts', matches: [{ line: 7, text: 'found it' }] }] }, 'found it'],
    [{ kind: 'list', entries: [{ path: 'src/a.ts', directory: false }] }, 'src/'],
    [{ kind: 'json', value: { count: 42 } }, 'count: 42'],
    [{ kind: 'web', results: [{ title: 'Guide', url: 'https://example.org/guide' }] }, 'example.org'],
    [{ kind: 'agent', status: 'running', task: 'Review', progress: 'Reading files' }, 'Reading files'],
    [{ kind: 'error', message: 'Permission denied', detail: 'Stack' }, 'Permission denied'],
  ]
  const texts: string[] = []
  const renderer = {
    applyBatch(json: string) {
      for (const [op, , value] of JSON.parse(json)) if (op === 'setText') texts.push(value)
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  try {
    for (const [preview, expected] of cases) {
      texts.length = 0
      flushSync(() => root.render(<ThemeProvider><ToolPreviewBody key={preview.kind} stateKey={preview.kind} preview={preview} threadId="thread" /></ThemeProvider>))
      expect(texts.join(' ')).toContain(expected)
    }
  } finally {
    root.unmount()
  }
})

test('an opened folder stays open after its page unmounts, and only in its own result', () => {
  const texts: string[] = [], labels = new Map<string, number>()
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, key, value] of JSON.parse(json)) {
        if (op === 'setText') texts.push(key)
        if (op === 'setCustomProp' && key === 'aria-label') labels.set(value, id)
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {},
  }
  const root = createRoot(renderer)
  const entries = ['src/lib/a.ts', 'src/lib/b.ts', 'docs/c.md'].map(path => ({ path, directory: false }))
  const render = (stateKey: string) => {
    flushSync(() => root.render(null))
    texts.length = 0
    flushSync(() => root.render(<ThemeProvider><ToolPreviewBody stateKey={stateKey} preview={{ kind: 'list', entries }} threadId="thread" /></ThemeProvider>))
    return texts.join(' ')
  }
  const click = (label: string) => flushSync(() => handleGpuixEvent({ elementId: labels.get(label), eventType: 'click' }, renderer))
  try {
    expect(render('one')).not.toContain('lib/')
    click('Expand src/')
    click('Collapse lib/')
    expect(render('one')).toContain('▸ lib/')
    expect(render('two')).not.toContain('lib/')
  } finally {
    root.unmount()
    resetRowState()
  }
})

test('command output shows an omission cue only when earlier output is clipped', () => {
  const texts: string[] = []
  const renderer = {
    applyBatch(json: string) {
      for (const [op, , value] of JSON.parse(json)) if (op === 'setText') texts.push(value)
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  const render = (text: string) => {
    texts.length = 0
    flushSync(() => root.render(<ThemeProvider><ToolPreviewBody stateKey={text.length > 100 ? 'long' : 'short'} preview={{ kind: 'command', command: 'git diff', text }} threadId="thread" /></ThemeProvider>))
    return texts.join('\n')
  }
  try {
    const short = render('line 1\nline 2')
    expect(short).not.toContain('Earlier output omitted')
    expect(short).toContain('line 1')

    const longText = `${'x'.repeat(100)}BROKEN_HEAD\n` + Array.from({ length: 40 }, (_, i) => `row-${i} ${'a'.repeat(220)}`).join('\n')
    const long = render(longText)
    expect(long).toContain('Earlier output omitted')
    expect(long).not.toContain('BROKEN_HEAD')
    expect(long).toContain('row-39')
  } finally {
    root.unmount()
    resetRowState()
  }
})

test('gitLog renders short hash, subject, author, and date as separate fields', () => {
  const texts: string[] = []
  const renderer = {
    applyBatch(json: string) {
      for (const [op, , value] of JSON.parse(json)) if (op === 'setText') texts.push(value)
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  try {
    flushSync(() => root.render(
      <ThemeProvider>
        <ToolPreviewBody
          stateKey="git-log-fields"
          threadId="thread"
          preview={{
            kind: 'gitLog',
            commits: [
              { hash: 'abcdef1234567890abcdef1234567890abcdef12', message: 'Route git blob reads', author: 'Jane Doe', date: '2 days ago' },
            ],
          }}
        />
      </ThemeProvider>
    ))
    expect(texts).toContain('abcdef1')
    expect(texts).toContain('Route git blob reads')
    expect(texts).toContain('Jane Doe · 2 days ago')
  } finally {
    root.unmount()
    resetRowState()
  }
})

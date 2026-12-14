import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { ThemeProvider } from '../ui.tsx'
import { ToolPreviewBody } from './ToolPreviewBody.tsx'
import type { ToolPreview } from '../../../../packages/koko-client/src/toolPreviewTypes.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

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
      flushSync(() => root.render(<ThemeProvider><ToolPreviewBody key={preview.kind} preview={preview} threadId="thread" /></ThemeProvider>))
      expect(texts.join(' ')).toContain(expected)
    }
  } finally {
    root.unmount()
  }
})

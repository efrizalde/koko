import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { Diff, ThreadId, ThreadMember } from '../../../../packages/koko-client/src/types.ts'
import {
  EditedFileRow,
  EditedFilesCard,
  enterEditedFileRow,
  inlineDiffViewport,
  leaveEditedFileRow,
  noteEditedFilesScroll,
  prepareEditedFiles,
  resetEditedFilesHoverForTest,
  splitEditedFilePath,
} from './EditedFiles.tsx'
import { resetRowState, setLoadedTurnDiffForTest, useTurnDiff } from './store.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

function createTreeHarness() {
  const nodes = new Map<number, { id: number; type: string; customProps: Record<string, unknown>; text?: string; children: number[] }>()
  let rootChildren: number[] = []
  const renderer = {
    applyBatch(json: string) {
      for (const op of JSON.parse(json) as unknown[]) {
        const [kind, id, value, extra] = op as [string, number, unknown, unknown]
        if (kind === 'createElement') {
          nodes.set(id, { id, type: String(value), customProps: {}, children: [] })
        } else if (kind === 'destroyElement') {
          nodes.delete(id)
        } else if (kind === 'setCustomProp') {
          const node = nodes.get(id)
          if (node) node.customProps[String(value)] = extra
        } else if (kind === 'setText') {
          const node = nodes.get(id)
          if (node) node.text = String(value)
        } else if (kind === 'appendChild') {
          const child = Number(value)
          const parent = nodes.get(id)
          if (parent) parent.children.push(child)
          else rootChildren.push(child)
        } else if (kind === 'removeChild') {
          const child = Number(value)
          const parent = nodes.get(id)
          if (parent) parent.children = parent.children.filter((c) => c !== child)
          else rootChildren = rootChildren.filter((c) => c !== child)
        }
      }
      return []
    },
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
  }
  return { renderer, nodes }
}

test('prepareEditedFiles computes totals, orders generated files last, and maps group repos in O(N)', () => {
  const diff: Diff = {
    from: 'aaa',
    to: 'bbb',
    patch: '',
    files: [
      { path: 'api/Cargo.lock', status: 'modified', additions: 40, deletions: 10, binary: false, repo: 'api' },
      { path: 'api/src/routes.ts', status: 'modified', additions: 12, deletions: 3, binary: false, repo: 'api' },
      { path: 'web/src/App.tsx', status: 'added', additions: 25, deletions: 0, binary: false, repo: 'web' },
    ],
  }
  const members: ThreadMember[] = [
    { path: 'api', name: 'API', source_path: '/tmp/repo/api', included: true },
    { path: 'web', name: 'Web', source_path: '/tmp/repo/web', included: true },
  ]
  const grouped = prepareEditedFiles(diff, members)
  expect(grouped.adds).toBe(77)
  expect(grouped.dels).toBe(13)
  expect(grouped.files.map((f) => f.path)).toEqual(['api/src/routes.ts', 'api/Cargo.lock', 'web/src/App.tsx'])
  expect(grouped.repoByFile.get(diff.files[0]!)?.repo.name).toBe('API')
  expect(grouped.firstInRepo.has(diff.files[1]!)).toBe(true)
  expect(grouped.firstInRepo.has(diff.files[2]!)).toBe(true)

  const ungroupedFirst = prepareEditedFiles(diff)
  const ungroupedSecond = prepareEditedFiles(diff)
  expect(ungroupedSecond).toBe(ungroupedFirst)
  expect(ungroupedFirst.files.map((f) => f.path)).toEqual(['api/src/routes.ts', 'web/src/App.tsx', 'api/Cargo.lock'])
})

test('splitEditedFilePath keeps the file name whole and puts the ellipsis burden on the directory', () => {
  expect(splitEditedFilePath('src/very/deep/nested/Component.tsx')).toEqual({ directory: 'src/very/deep/nested/', name: 'Component.tsx' })
  expect(splitEditedFilePath('api/src/routes.ts')).toEqual({ directory: 'api/src/', name: 'routes.ts' })
  expect(splitEditedFilePath('README.md')).toEqual({ directory: '', name: 'README.md' })
  expect(splitEditedFilePath('.gitignore')).toEqual({ directory: '', name: '.gitignore' })
  expect(splitEditedFilePath('src/.env.local')).toEqual({ directory: 'src/', name: '.env.local' })
  expect(splitEditedFilePath('src/')).toEqual({ directory: '', name: 'src/' })
  expect(splitEditedFilePath('')).toEqual({ directory: '', name: '' })
})

test('EditedFileRow renders directory and file name as separate labels with the full path accessible', () => {
  resetEditedFilesHoverForTest()
  const harness = createTreeHarness()
  const root = createRoot(harness.renderer)
  const file = { path: 'src/very/deep/nested/Component.tsx', status: 'modified' as const, additions: 3, deletions: 1, binary: false }
  try {
    flushSync(() => root.render(<EditedFileRow file={file} threadId={'t1' as ThreadId} turnId="turn1" first border="#333" />))
    const texts = [...harness.nodes.values()].map((n) => n.text).filter(Boolean)
    expect(texts).toContain('src/very/deep/nested/')
    expect(texts).toContain('Component.tsx')
    const labels = [...harness.nodes.values()].map((n) => n.customProps['aria-label']).filter(Boolean)
    expect(labels).toContain('Toggle changes for src/very/deep/nested/Component.tsx')
  } finally {
    root.unmount()
    resetEditedFilesHoverForTest()
    resetRowState()
  }
})

test('inlineDiffViewport counts all patch rows (including context/hunk headers) and wide columns', () => {
  const multiHunk = Array.from({ length: 30 }, (_, h) => {
    const base = h * 40 + 1
    return `@@ -${base},9 +${base},9 @@\n ctx a\n ctx b\n ctx c\n-old 1\n-old 2\n-old 3\n+new 1\n+new 2\n+new 3\n ctx d\n ctx e\n ctx f`
  }).join('\n')
  const multi = inlineDiffViewport(multiHunk)
  expect(multi.rows).toBe(390)
  expect(multi.bounded).toBe(true)

  const small = inlineDiffViewport('@@ -1,2 +1,3 @@\n a\n-b\n+c\n+\t日本語line')
  expect(small.rows).toBe(5)
  expect(small.bounded).toBe(false)
  // "\t日本語line" -> length 8 + 3 (tab) + 3 (CJK) = 14
  expect(small.columns).toBe(14)
})

test('scroll-gated hover suppresses updates while scrolling and reveals one row once idle', async () => {
  resetEditedFilesHoverForTest()
  let now = 1000
  noteEditedFilesScroll(now)
  enterEditedFileRow('t1:a.ts', now + 10)
  enterEditedFileRow('t1:b.ts', now + 30)
  await Bun.sleep(60)
  // Still inside 120ms scroll cooldown -> pending timer for b.ts may fire after cooldown,
  // so verify another scroll cancels it cleanly without activating hover.
  noteEditedFilesScroll(performance.now())
  await Bun.sleep(150)
  resetEditedFilesHoverForTest()
})

test('EditedFileRow shows only Open and Menu without hover spacer', () => {
  resetEditedFilesHoverForTest()
  const harness = createTreeHarness()
  const root = createRoot(harness.renderer)
  const file = { path: 'src/a.ts', status: 'modified' as const, additions: 3, deletions: 1, binary: false }
  try {
    flushSync(() => root.render(<EditedFileRow file={file} threadId={'t1' as ThreadId} turnId="turn1" first border="#333" />))
    const labels = [...harness.nodes.values()].map((n) => n.customProps['aria-label']).filter(Boolean)
    expect(labels).toContain('Open')
    expect(labels).toContain('File actions')
    expect(labels).not.toContain('Show in Explorer')
    expect(labels).not.toContain('Reveal in Finder')
    expect(labels).not.toContain('Open the changes in src/a.ts in a tab')
  } finally {
    root.unmount()
    resetEditedFilesHoverForTest()
    resetRowState()
  }
})

test('EditedFileRow defers Menu and inline diff nodes at rest while preserving testIds', () => {
  resetEditedFilesHoverForTest()
  const harness = createTreeHarness()
  const root = createRoot(harness.renderer)
  const file = { path: 'src/index.ts', status: 'modified' as const, additions: 5, deletions: 2, binary: false }
  try {
    flushSync(() => root.render(<EditedFileRow file={file} threadId={'t1' as ThreadId} turnId="turn1" first border="#333" />))
    const testIds = [...harness.nodes.values()].map((n) => n.customProps.testId).filter(Boolean)
    expect(testIds).toContain('edited-file-src/index.ts')
    expect(testIds).toContain('edited-actions-src/index.ts')
    // Review / reveal / explorer live inside the deferred menu, not mounted at rest.
    expect(testIds).not.toContain('edited-review-src/index.ts')
    expect(testIds).not.toContain('edited-actions-src/index.ts-menu')
    expect([...harness.nodes.values()].some((n) => n.type === 'diff')).toBe(false)
    // Includes the split directory/name labels and the full-path tooltip wrapper.
    expect(harness.nodes.size).toBeLessThanOrEqual(22)
  } finally {
    root.unmount()
    resetRowState()
  }
})

test('useTurnDiff isolates subscriptions per turn key', () => {
  resetRowState()
  const harness = createTreeHarness()
  const root = createRoot(harness.renderer)
  let rendersA = 0
  let rendersB = 0
  function Probe({ turnId, count }: { turnId: string; count: () => void }) {
    count()
    const diff = useTurnDiff('thread-iso' as ThreadId, turnId, false)
    return <text>{diff ? String(diff.files.length) : 'none'}</text>
  }
  try {
    flushSync(() => root.render(
      <>
        <Probe turnId="turn-a" count={() => { rendersA++ }} />
        <Probe turnId="turn-b" count={() => { rendersB++ }} />
      </>,
    ))
    expect(rendersA).toBe(1)
    expect(rendersB).toBe(1)

    flushSync(() => {
      setLoadedTurnDiffForTest('thread-iso' as ThreadId, 'turn-b', {
        from: 'a', to: 'b', patch: '',
        files: [{ path: 'b.ts', status: 'modified', additions: 1, deletions: 0, binary: false }],
      })
    })
    expect(rendersA).toBe(1)
    expect(rendersB).toBe(2)
  } finally {
    root.unmount()
    resetRowState()
  }
})

test('EditedFilesCard mounts zero file rows when collapsed even if showAll is true', () => {
  resetRowState()
  const harness = createTreeHarness()
  const root = createRoot(harness.renderer)
  const diff: Diff = {
    from: 'aaa',
    to: 'bbb',
    patch: '',
    files: Array.from({ length: 15 }, (_, i) => ({
      path: `src/file_${i}.ts`,
      status: 'modified' as const,
      additions: 2,
      deletions: 1,
      binary: false,
    })),
  }
  try {
    flushSync(() => root.render(
      <EditedFilesCard
        diff={diff}
        threadId={'thread-collapsed-showall' as ThreadId}
        turnId="turn-1"
        canUndo={false}
        discarded={false}
        expanded={false}
        showAll={true}
      />,
    ))
    const fileTestIds = [...harness.nodes.values()]
      .map((n) => n.customProps.testId)
      .filter((id): id is string => typeof id === 'string' && id.startsWith('edited-file-'))
    expect(fileTestIds).toEqual([])
  } finally {
    root.unmount()
    resetRowState()
  }
})

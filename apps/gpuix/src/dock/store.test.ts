import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { dockGeometry, dockTabLabel, legacyTerminalThreads, restoreDockChoices } from './store.ts'

describe('dock layout and thread choices', () => {
  test('a renamed tab label keeps a character whole at the cap', () => {
    const family = '👨‍👩‍👧'
    expect(dockTabLabel(`  ${'a'.repeat(79)}${family}  `)).toBe('a'.repeat(79))
    expect(dockTabLabel(`${'a'.repeat(72)}${family}`)).toBe(`${'a'.repeat(72)}${family}`)
    const restored = restoreDockChoices([['thread-1', { tabs: ['explorer'], tab: 'explorer', labels: { explorer: `${'a'.repeat(79)}${family}` } }]])
    expect(restored.get('thread-1')?.labels?.explorer).toBe('a'.repeat(79))
  })
  test('reserves 320px for chat and overlays below 736px of available space', () => {
    expect(dockGeometry(1280, 256, 900)).toEqual({ overlay: false, max: 644, width: 644 })
    expect(dockGeometry(980, 256, 900)).toEqual({ overlay: true, max: 664, width: 664 })
    expect(dockGeometry(980, 0, 200)).toEqual({ overlay: false, max: 600, width: 416 })
  })
  test('closing the active tab chooses its neighbour, then leaves a real empty strip', async () => {
    const result = await isolated(`
      const id = 'dock-test-close'; const states = [];
      setDock(id, { tabs: ['agents', 'changes', 'activity'], tab: 'changes', open: true });
      closeTab(id, 'changes'); states.push(getDock(id).tab);
      closeTab(id, 'activity'); states.push(getDock(id).tab);
      closeTab(id, 'agents'); states.push(getDock(id));
      console.log(JSON.stringify(states));
    `)
    expect(result[0]).toBe('activity')
    expect(result[1]).toBe('agents')
    expect(result[2].tabs).toEqual([])
    expect(result[2].tab).toBeNull()
    expect(result[2].open).toBe(true)
  })
  test('tabs and widths stay with their thread and choosing an open tab never duplicates it', async () => {
    const [a, b] = await isolated(`
      setDock('dock-test-a', { width: 600, open: true });
      chooseTab('dock-test-a', 'explorer'); chooseTab('dock-test-a', 'explorer');
      chooseTab('dock-test-b', 'changes');
      console.log(JSON.stringify([getDock('dock-test-a'), getDock('dock-test-b')]));
    `)
    expect(a.tabs).toEqual(['explorer'])
    expect(a.width).toBe(600)
    expect(b.tabs).toEqual(['changes'])
    expect(b.open).toBe(false)
  })
  test('preview replacement keeps dirty files, and closing a dirty file waits for confirmation', async () => {
    const [before, after] = await isolated(`
      import { openBuffer, setBufferText, bufferKey } from ${JSON.stringify(path.resolve(import.meta.dir, 'fileBuffers.ts'))}
      const id = 'editing', root = { threadId: id }
      chooseTab(id, 'explorer')
      openDockFile(id, 'file:thread:first.ts', true)
      openDockFile(id, 'file:thread:next.ts', true)
      openBuffer(root, 'next.ts', { content: 'saved' })
      setBufferText(bufferKey(root, 'next.ts'), 'unsaved')
      openDockFile(id, 'diff:another.ts', true)
      const before = getDock(id)
      closeTab(id, 'file:thread:next.ts')
      openDockFile(id, 'diff:another.ts')
      openDockFile(id, 'file:project:third.ts', true)
      console.log(JSON.stringify([before, getDock(id)]))
    `)
    expect(before.tabs).toEqual(['explorer', 'file:thread:next.ts', 'diff:another.ts'])
    expect(after.tabs).toEqual([...before.tabs, 'file:project:third.ts'])
    expect(after.preview).toBe('file:project:third.ts')
  })
  test('a kept open adds its own tab beside the preview, and reopening focuses instead of duplicating', async () => {
    const [kept, refocused, promoted] = await isolated(`
      const id = 'kept-open'; const states = [];
      chooseTab(id, 'explorer')
      openDockFile(id, 'file:project:first.pdf', true)
      openDockFile(id, 'file:project:second.pdf')
      states.push(getDock(id))
      openDockFile(id, 'file:project:second.pdf')
      states.push(getDock(id))
      openDockFile(id, 'file:project:first.pdf')
      states.push(getDock(id))
      console.log(JSON.stringify(states));
    `)
    expect(kept.tabs).toEqual(['explorer', 'file:project:first.pdf', 'file:project:second.pdf'])
    expect(kept.tab).toBe('file:project:second.pdf')
    expect(kept.preview).toBe('file:project:first.pdf')
    expect(refocused.tabs).toEqual(kept.tabs)
    expect(refocused.preview).toBe('file:project:first.pdf')
    expect(promoted.tabs).toEqual(kept.tabs)
    expect(promoted.tab).toBe('file:project:first.pdf')
    expect(promoted.preview).toBeUndefined()
  })
  test('shared width applies to every thread, per-thread widths return when it goes off, and back on reuses it', async () => {
    const states = await isolated(`
      const states = [];
      setDock('shared-a', { width: 600, open: true });
      setDock('shared-b', { width: 500, open: true });
      setSharePanelWidth(true);
      states.push([getDock('shared-a').width, getDock('shared-b').width]);
      setDock('shared-a', { width: 720 });
      states.push([getDock('shared-a').width, getDock('shared-b').width, getDock('shared-new').width]);
      chooseTab('shared-b', 'explorer');
      setSharePanelWidth(false);
      states.push([getDock('shared-a').width, getDock('shared-b').width, getDock('shared-b').tabs]);
      setSharePanelWidth(true);
      states.push([getDock('shared-a').width, getDock('shared-b').width]);
      console.log(JSON.stringify(states));
    `)
    // Seeded from the current (home) thread, then one resize re-widths both and a new thread.
    expect(states[0]).toEqual([538, 538])
    expect(states[1]).toEqual([720, 720, 720])
    // A non-width change under sharing never overwrites the thread's own stored width.
    expect(states[2]).toEqual([600, 500, ['explorer']])
    expect(states[3]).toEqual([720, 720])
  })
  test('a narrow window clamps the shared width for display and widening there cannot shrink it', async () => {
    const states = await isolated(`
      const states = [];
      setSharePanelWidth(true);
      setDock('narrow-a', { width: 900 });
      states.push(dockGeometry(980, 256, getDock('narrow-a').width).width);
      states.push(getDock('narrow-a').width);
      startDockDrag({ id: 'narrow-a', x: 100, width: getDock('narrow-a').width, max: 664 });
      moveDockDrag(60);
      states.push(getDock('narrow-a').width);
      moveDockDrag(400);
      states.push(getDock('narrow-a').width);
      finishDockDrag();
      console.log(JSON.stringify(states));
    `)
    expect(states).toEqual([664, 900, 900, 600])
  })
  test('late side chat creation respects a tab switch, collapse or explicit close', async () => {
    const [switched, closed, reopened] = await isolated(`
      chooseTab('a', 'side'); chooseTab('a', 'agents')
      finishSideChat('a', 'fork', undefined)
      const switched = getDock('a')
      chooseTab('a', 'side'); closeTab('a', 'side')
      finishSideChat('a', 'other', undefined)
      const closed = getDock('a')
      openSideThread('a', 'fork'); openSideThread('a', 'a')
      console.log(JSON.stringify([switched, closed, getDock('a')]))
    `)
    expect(switched).toMatchObject({ open: false, tab: 'agents', tabs: ['side:fork', 'agents'] })
    expect(closed.tabs).toEqual(['side:fork', 'agents'])
    expect(reopened).toMatchObject({ open: true, tab: 'side:fork', tabs: ['side:fork', 'agents'] })
  })
})

test('restoring dock preferences rejects corrupt values and stale tabs', () => {
  expect(restoreDockChoices({ corrupt: true }).size).toBe(0)
  const restored = restoreDockChoices([null, ['thread', { open: true, tabs: ['agents', 'unknown', 'agents'], tab: 'unknown', width: -5, instant: true }]])
  expect(restored.get('thread')).toEqual({ open: true, tabs: ['agents'], tab: 'agents', width: 416, instant: false })
  expect(restoreDockChoices([['t', { tabs: ['side:', 'side:t', 'side:bad/id', 'side:x', 'side:x'] }]]).get('t')?.tabs).toEqual(['side:x'])
  // Terminal, preview and review open as tabs beside the chat since ADE-54: saved dock choices drop them.
  expect(restoreDockChoices([['t', { open: true, tabs: ['terminal', 'preview', 'review', 'explorer'], tab: 'terminal' }]]).get('t')).toMatchObject({ tabs: ['explorer'], tab: 'explorer' })
})

// Persistence is part of setDock now: even a bare `bun test` must not save test
// thread IDs into the user's preferences. Each mutation test owns its process.
async function isolated(source: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gpuix-scratch-dock-test-'))
  try {
    const child = Bun.spawn(['bun', '-e', `import { setDock, getDock, closeTab, chooseTab, openDockFile, openSideThread, finishSideChat, setSharePanelWidth, dockGeometry, startDockDrag, moveDockDrag, finishDockDrag } from ${JSON.stringify(path.resolve(import.meta.dir, 'store.ts'))}; ${source}`], { env: { ...process.env, KOKO_DATA_DIR: dir, KOKO_CLIENT_CONFIG_DIR: path.join(dir, 'config'), KOKO_URL: '', KOKO_TOKEN: '' }, stdout: 'pipe', stderr: 'pipe' })
    const output = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    return JSON.parse(output)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('threads whose saved dock had the old terminal panel', () => {
  expect(legacyTerminalThreads([['a', { tabs: ['terminal', 'explorer'] }], ['b', { tabs: ['explorer'] }], null, ['c', {}], 'x'])).toEqual(['a'])
  expect(legacyTerminalThreads({ corrupt: true })).toEqual([])
})

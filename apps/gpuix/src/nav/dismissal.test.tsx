import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useState, type ReactNode } from 'react'

// The exit only plays with the patched native addon; pretend it is built so a
// pointer dismissal stays mounted (leaving) while a keyboard one is gone.
mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const localBuild = await import('../native/local-build.ts')
mock.module('../native/local-build.ts', () => ({ ...localBuild, PATCHED_NATIVE: true }))
const { Menu, ContextMenu, MenuItem, MenuSub, Dialog, DialogHeader } = await import('./overlay.tsx')
const { PickerMenu, PickerItem } = await import('../composer/Menu.tsx')
const { AlertDialog, AlertDialogClose } = await import('../kit/AlertDialog.tsx')
const { Sheet } = await import('../kit/Sheet.tsx')
const { Select } = await import('../kit/Select.tsx')
const { CrashOffer } = await import('../dialogs/CrashOffer.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

/** Records the element tree, test ids and focus, and delivers events to one element. */
function harness() {
  const children = new Map<number, number[]>(), custom = new Map<number, Record<string, any>>()
  const focused: number[] = []
  const roots: number[] = []
  const destroyed = new Set<number>()
  const detach = (id: number) => { for (const list of children.values()) { const at = list.indexOf(id); if (at >= 0) list.splice(at, 1) } }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { children.set(id, []); custom.set(id, {}) }
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'appendChild') { detach(a); children.get(id)!.push(a) }
        else if (op === 'insertBefore') { detach(a); const list = children.get(id)!; const at = list.indexOf(b); list.splice(at < 0 ? list.length : at, 0, a) }
        else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') { detach(id); destroyed.add(id); gone.push(id) }
        else if (op === 'setRoot' && !roots.includes(id)) roots.push(id)
      }
      return gone
    },
    getWindowSize: () => ({ width: 1200, height: 800 }),
    getElementBounds: () => null,
    getFocusedElementId: () => focused[focused.length - 1] ?? null,
    focusElement(id: number) { focused.push(id) },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  // Anchored layers are their own roots; a destroyed root's subtree is gone with it.
  const all = () => [...new Set(roots.filter(id => !destroyed.has(id)).flatMap(id => walk(id)))]
  const find = (testId: string) => all().find(id => custom.get(id)?.testId === testId)!
  return {
    close: () => { flushSync(() => root.render(null)) },
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find,
    focused,
    props: (testId: string) => custom.get(find(testId))!,
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
    /** Finish the exit tween of a leaving panel. */
    left: (testId: string) => {
      const id = find(testId)
      flushSync(() => handleGpuixEvent({ elementId: id, eventType: 'motionComplete', motionGeneration: custom.get(id)?.paintTransform?.generation }, renderer))
    },
  }
}

test('a menu opened by pointer closes at once on Escape, focus back on the trigger, and reopens', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><Menu testId="root" trigger={() => <div />}>
      <MenuItem id="a" testId="a" label="Alpha" onSelect={() => {}} />
    </Menu></ThemeProvider>)
    h.fire(h.find('root'), { eventType: 'click' })
    expect(h.find('root-menu')).toBeDefined()
    h.fire(h.find('root-menu'), { eventType: 'keyDown', key: 'escape' })
    expect(h.find('root-menu')).toBeUndefined()
    expect(h.focused[h.focused.length - 1]).toBe(h.find('root'))
    h.fire(h.find('root'), { eventType: 'click' })
    expect(h.find('root-menu')).toBeDefined()
  } finally { h.close() }
})

test('Enter picks and removes a menu at once; a click pick plays the exit first', () => {
  const h = harness()
  const picked: string[] = []
  try {
    h.render(<ThemeProvider><Menu testId="root" trigger={() => <div />}>
      <MenuItem id="a" testId="a" label="Alpha" onSelect={() => picked.push('a')} />
      <MenuItem id="b" testId="b" label="Beta" onSelect={() => picked.push('b')} />
    </Menu></ThemeProvider>)
    h.fire(h.find('root'), { eventType: 'click' })
    h.fire(h.find('root-menu'), { eventType: 'mouseMove', x: 10, y: 10 })
    h.fire(h.find('b'), { eventType: 'mouseMove', x: 10, y: 10 })
    h.fire(h.find('root-menu'), { eventType: 'keyDown', key: 'enter' })
    expect(picked).toEqual(['b'])
    expect(h.find('root-menu')).toBeUndefined()
    // Reopen and pick by click after keyboard navigation: the exit plays.
    h.fire(h.find('root'), { eventType: 'click' })
    h.fire(h.find('root-menu'), { eventType: 'keyDown', key: 'down' })
    h.fire(h.find('a'), { eventType: 'click' })
    expect(picked).toEqual(['b', 'a'])
    expect(h.find('root-menu')).toBeDefined()
    expect(h.props('root-menu').paintTransform.animate.opacity).toBe(0)
    expect(h.props('root-menu').tabIndex).toBe(-1)
    h.left('root-menu')
    expect(h.find('root-menu')).toBeUndefined()
  } finally { h.close() }
})

test('a submenu pick follows the input: Enter removes the whole tree, a click leaves it exiting', () => {
  const h = harness()
  const picked: string[] = []
  const view = () => <ThemeProvider><Menu testId="root" trigger={() => <div />}>
    <MenuSub id="sub" testId="sub" label="More">
      <MenuItem id="x" testId="x" label="Xray" onSelect={() => picked.push('x')} />
    </MenuSub>
  </Menu></ThemeProvider>
  try {
    h.render(view())
    h.fire(h.find('root'), { eventType: 'click' })
    h.fire(h.find('root-menu'), { eventType: 'keyDown', key: 'down' })
    h.fire(h.find('root-menu'), { eventType: 'keyDown', key: 'right' })
    expect(h.find('sub-menu')).toBeDefined()
    h.fire(h.find('root-menu'), { eventType: 'keyDown', key: 'enter' })
    expect(picked).toEqual(['x'])
    expect(h.find('root-menu')).toBeUndefined()
    expect(h.find('sub-menu')).toBeUndefined()
    h.fire(h.find('root'), { eventType: 'click' })
    h.fire(h.find('sub'), { eventType: 'click' })
    expect(h.find('sub-menu')).toBeDefined()
    h.fire(h.find('x'), { eventType: 'click' })
    expect(picked).toEqual(['x', 'x'])
    expect(h.find('root-menu')).toBeDefined()
    expect(h.find('sub-menu')).toBeDefined()
    h.left('root-menu')
    expect(h.find('root-menu')).toBeUndefined()
    expect(h.find('sub-menu')).toBeUndefined()
  } finally { h.close() }
})

test('a context menu calls onClose at once on Escape and after the exit on a click pick', () => {
  const h = harness()
  const picked: string[] = []
  let closes = 0
  function Host() {
    const [open, setOpen] = useState(true)
    return open ? <ContextMenu at={{ x: 40, y: 40 }} testId="ctx" onClose={() => { closes++; setOpen(false) }}>
      <MenuItem id="a" testId="a" label="Alpha" onSelect={() => picked.push('a')} />
    </ContextMenu> : <div testId="closed" />
  }
  try {
    h.render(<ThemeProvider><Host /></ThemeProvider>)
    h.fire(h.find('a'), { eventType: 'click' })
    expect(picked).toEqual(['a'])
    expect(closes).toBe(0)
    expect(h.find('ctx')).toBeDefined()
    h.left('ctx')
    expect(closes).toBe(1)
    expect(h.find('closed')).toBeDefined()
    h.render(<ThemeProvider><Host key="again" /></ThemeProvider>)
    h.fire(h.find('ctx'), { eventType: 'keyDown', key: 'escape' })
    expect(closes).toBe(2)
    expect(h.find('ctx')).toBeUndefined()
  } finally { h.close() }
})

test('Escape closes a dialog at once; a busy dialog that declines stays fully present', () => {
  const h = harness()
  let closes = 0
  let busy = true
  function Host() {
    const [open, setOpen] = useState(true)
    return open ? <Dialog testId="dialog" onClose={() => { closes++; if (!busy) setOpen(false) }}>
      <DialogHeader title="Title" onClose={() => { closes++; if (!busy) setOpen(false) }} />
    </Dialog> : <div testId="closed" />
  }
  try {
    h.render(<ThemeProvider><Host /></ThemeProvider>)
    h.fire(h.find('dialog'), { eventType: 'keyDown', key: 'escape' })
    expect(closes).toBe(1)
    expect(h.find('dialog')).toBeDefined()
    expect(h.props('dialog').paintTransform.animate.opacity).toBe(1)
    busy = false
    h.fire(h.find('dialog'), { eventType: 'keyDown', key: 'escape' })
    expect(closes).toBe(2)
    expect(h.find('dialog')).toBeUndefined()
    expect(h.find('closed')).toBeDefined()
    // The close button plays the exit before onClose runs.
    h.render(<ThemeProvider><Host key="again" /></ThemeProvider>)
    h.fire(h.find('dialog-close'), { eventType: 'click' })
    expect(closes).toBe(2)
    expect(h.find('dialog')).toBeDefined()
    expect(h.props('dialog').paintTransform.animate.opacity).toBe(0)
    h.left('dialog')
    expect(closes).toBe(3)
    expect(h.find('dialog')).toBeUndefined()
  } finally { h.close() }
})

test('canClose declines pointer dismissal before the exit; onLeaving claims an accepted one', () => {
  const h = harness()
  let closes = 0
  let leaving = 0
  let busy = true
  function Host() {
    const [open, setOpen] = useState(true)
    return open ? <Dialog testId="dialog" canClose={() => !busy} onLeaving={() => { leaving++ }} onClose={() => { closes++; setOpen(false) }}>
      <DialogHeader title="Title" onClose={() => { closes++; setOpen(false) }} />
      <div testId="result" />
    </Dialog> : <div testId="closed" />
  }
  try {
    h.render(<ThemeProvider><Host /></ThemeProvider>)
    // X, outside press and Escape while busy: no exit starts, onLeaving and
    // onClose never run, so an action settling fast inside the would-be
    // exit cannot close the dialog unseen.
    h.fire(h.find('dialog-close'), { eventType: 'click' })
    h.fire(h.find('dialog'), { eventType: 'mouseDownOutside' })
    h.fire(h.find('dialog'), { eventType: 'keyDown', key: 'escape' })
    expect(leaving).toBe(0)
    expect(closes).toBe(0)
    expect(h.find('dialog')).toBeDefined()
    expect(h.props('dialog').paintTransform.animate.opacity).toBe(1)
    // The action settles inside the would-be exit window: still present,
    // result kept, and only a fresh dismissal leaves.
    busy = false
    expect(h.find('dialog')).toBeDefined()
    expect(h.find('result')).toBeDefined()
    expect(h.props('dialog').paintTransform.animate.opacity).toBe(1)
    // An accepted outside press claims onLeaving at exit start, before onClose.
    h.fire(h.find('dialog'), { eventType: 'mouseDownOutside' })
    expect(leaving).toBe(1)
    expect(closes).toBe(0)
    expect(h.find('dialog')).toBeDefined()
    expect(h.props('dialog').paintTransform.animate.opacity).toBe(0)
    h.left('dialog')
    expect(closes).toBe(1)
    expect(h.find('closed')).toBeDefined()
    // The X after settling claims and closes the same way.
    h.render(<ThemeProvider><Host key="again" /></ThemeProvider>)
    h.fire(h.find('dialog-close'), { eventType: 'click' })
    expect(leaving).toBe(2)
    expect(closes).toBe(1)
    expect(h.props('dialog').paintTransform.animate.opacity).toBe(0)
    h.left('dialog')
    expect(closes).toBe(2)
    expect(h.find('dialog')).toBeUndefined()
    // Outside press after settling closes the same way.
    h.render(<ThemeProvider><Host key="third" /></ThemeProvider>)
    h.fire(h.find('dialog'), { eventType: 'mouseDownOutside' })
    expect(leaving).toBe(3)
    expect(h.props('dialog').paintTransform.animate.opacity).toBe(0)
    h.left('dialog')
    expect(closes).toBe(3)
    expect(h.find('dialog')).toBeUndefined()
  } finally { h.close() }
})

test('a picker menu closes at once from the keyboard and exits on a click pick', () => {
  const h = harness()
  const picked: string[] = []
  try {
    h.render(<ThemeProvider><PickerMenu testId="pick" trigger={() => <div />}>
      <PickerItem id="a" testId="a" onSelect={() => picked.push('a')}><div /></PickerItem>
    </PickerMenu></ThemeProvider>)
    h.fire(h.find('pick'), { eventType: 'click' })
    expect(h.find('pick-menu')).toBeDefined()
    h.fire(h.find('pick-menu'), { eventType: 'keyDown', key: 'escape' })
    expect(h.find('pick-menu')).toBeUndefined()
    h.fire(h.find('pick'), { eventType: 'click' })
    h.fire(h.find('pick-menu'), { eventType: 'keyDown', key: 'down' })
    h.fire(h.find('pick-menu'), { eventType: 'keyDown', key: 'space' })
    expect(picked).toEqual(['a'])
    expect(h.find('pick-menu')).toBeUndefined()
    h.fire(h.find('pick'), { eventType: 'click' })
    h.fire(h.find('a'), { eventType: 'click' })
    expect(picked).toEqual(['a', 'a'])
    expect(h.find('pick-menu')).toBeDefined()
    h.left('pick-menu')
    expect(h.find('pick-menu')).toBeUndefined()
  } finally { h.close() }
})

test('an alert dialog and a sheet close at once on Escape and exit on their buttons', async () => {
  const h = harness()
  function Host() {
    const [alert, setAlert] = useState(true)
    const [sheet, setSheet] = useState(false)
    return <>
      <div testId="open-sheet" onClick={() => setSheet(true)} />
      <AlertDialog open={alert} onOpenChange={setAlert} testId="alert">
        <AlertDialogClose testId="alert-close">Done</AlertDialogClose>
      </AlertDialog>
      <Sheet open={sheet} onOpenChange={setSheet} testId="sheet"><div /></Sheet>
    </>
  }
  try {
    h.render(<ThemeProvider><Host /></ThemeProvider>)
    expect(h.find('alert')).toBeDefined()
    h.fire(h.find('alert'), { eventType: 'keyDown', key: 'escape' })
    expect(h.find('alert')).toBeUndefined()
    await Bun.sleep(0)
    h.fire(h.find('open-sheet'), { eventType: 'click' })
    expect(h.find('sheet')).toBeDefined()
    h.fire(h.find('sheet'), { eventType: 'keyDown', key: 'escape' })
    expect(h.find('sheet')).toBeUndefined()
    await Bun.sleep(0)
    h.fire(h.find('open-sheet'), { eventType: 'click' })
    expect(h.find('sheet')).toBeDefined()
    h.fire(h.find('sheet-close'), { eventType: 'click' })
    expect(h.find('sheet')).toBeDefined()
    h.left('sheet')
    expect(h.find('sheet')).toBeUndefined()
  } finally { h.close() }
})

test('a select closes at once from the keyboard and exits on a click pick', async () => {
  const h = harness()
  const picked: string[] = []
  try {
    h.render(<ThemeProvider><Select testId="sel" options={[{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }]} onValueChange={v => picked.push(v)} /></ThemeProvider>)
    h.fire(h.find('sel-trigger'), { eventType: 'click' })
    expect(h.find('sel-popup')).toBeDefined()
    h.fire(h.find('sel-popup'), { eventType: 'keyDown', key: 'escape' })
    expect(h.find('sel-popup')).toBeUndefined()
    await Bun.sleep(0)
    h.fire(h.find('sel-trigger'), { eventType: 'click' })
    h.fire(h.find('sel-popup'), { eventType: 'keyDown', key: 'down' })
    h.fire(h.find('sel-popup'), { eventType: 'keyDown', key: 'enter' })
    expect(picked).toEqual(['a'])
    expect(h.find('sel-popup')).toBeUndefined()
    h.fire(h.find('sel-trigger'), { eventType: 'click' })
    h.fire(h.find('sel-option-b'), { eventType: 'click' })
    expect(picked).toEqual(['a', 'b'])
    expect(h.find('sel-popup')).toBeDefined()
    h.left('sel-popup')
    expect(h.find('sel-popup')).toBeUndefined()
  } finally { h.close() }
})

test('the crash offer fills when unanswered and stays silent when answered before the fill', async () => {
  const h = harness()
  const draft = { title: 'Draft title stays private', body: 'Draft body stays private' }
  const view = (key: string) => <ThemeProvider><CrashOffer key={key} draft={draft} close={() => {}} /></ThemeProvider>
  const label = () => h.props('crash-offer-announcer')['aria-label'] as string
  try {
    h.render(view('open'))
    expect(label()).toBe('')
    await Bun.sleep(80)
    h.render(view('open'))
    expect(label()).toContain('Koko closed unexpectedly')
    expect(label()).not.toContain('Draft')
    // Each pointer answer plays the exit with the children still mounted.
    // Answering inside the fill window must cancel the pending line, so it
    // never speaks over the choice or the report sheet opening.
    for (const answer of ['crash-dismiss', 'crash-report', 'outside'] as const) {
      h.render(view(answer))
      expect(label()).toBe('')
      if (answer === 'outside') h.fire(h.find('crash-offer'), { eventType: 'mouseDownOutside' })
      else h.fire(h.find(answer), { eventType: 'click' })
      await Bun.sleep(80)
      h.render(view(answer))
      expect(label()).toBe('')
      if (h.find('crash-offer')) h.left('crash-offer')
    }
  } finally { h.close() }
})

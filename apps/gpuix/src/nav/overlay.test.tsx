import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

const { Menu, ContextMenu, MenuItem, MenuSub, Tip, tipLayout, TIP_MAX_WIDTH, MENU_DESCRIPTION_LIMIT, menuDescription } = await import('./overlay.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const { PickerMenu, PickerItem, CheckMark } = await import('../composer/Menu.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

type Box = { x: number; y: number; width: number; height: number }

/** Records the element tree, styles, and test ids, and delivers events to one element. */
function harness(opts?: { windowSize?: { width: number; height: number }; getBounds?: (id: number, custom: Record<string, any> | undefined, children: number[]) => Box | null }) {
  const bounds: Record<string, Box> = {
    "root-menu": { x: 100, y: 50, width: 220, height: 300 },
    "remote-menu": { x: 320, y: 75, width: 216, height: 80 },
  }
  const children = new Map<number, number[]>(), custom = new Map<number, Record<string, any>>(), styles = new Map<number, Record<string, any>>(), types = new Map<number, string>(), words = new Map<number, string>()
  const revealed: number[] = []
  let rootId = 0
  const detach = (id: number) => { for (const list of children.values()) { const at = list.indexOf(id); if (at >= 0) list.splice(at, 1) } }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { children.set(id, []); custom.set(id, {}); styles.set(id, {}); types.set(id, a) }
        else if (op === 'setStyle') styles.set(id, a ?? {})
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'setText') words.set(id, String(a ?? ''))
        else if (op === 'appendChild') { detach(a); children.get(id)!.push(a) }
        else if (op === 'insertBefore') { detach(a); const list = children.get(id)!; const at = list.indexOf(b); list.splice(at < 0 ? list.length : at, 0, a) }
        else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') { detach(id); gone.push(id) }
        else if (op === 'setRoot') rootId = id
      }
      return gone
    },
    getWindowSize: () => opts?.windowSize ?? { width: 1200, height: 800 },
    getElementBounds: (id: number) => opts?.getBounds?.(id, custom.get(id), children.get(id) ?? []) ?? bounds[custom.get(id)?.testId] ?? null,
    focusElement() {},
    scrollIntoView: (id: number) => { revealed.push(id) },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  const parent = (id: number) => [...children.entries()].find(([, list]) => list.includes(id))?.[0]
  return {
    close: () => { flushSync(() => root.render(null)) },
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId)!,
    walk: () => walk(rootId),
    parent,
    children,
    revealed,
    custom,
    styles,
    types,
    words,
    props: (testId: string) => custom.get(walk(rootId).find(id => custom.get(id)?.testId === testId)!),
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}


const pause = () => Bun.sleep(75)
const point = { x: 200, y: 90 }
function menuHarness() {
  const h = harness()
  const picked: string[] = []
  h.render(<ThemeProvider><Menu testId="root" open trigger={() => <div />}>
    <MenuItem id="terminal" testId="terminal" label="New terminal" description={'Opens a shell here. '.repeat(12)} onSelect={() => {}} />
    <MenuSub id="remote" testId="remote" label="New terminal on…">
      <MenuItem id="satya" testId="satya" label="SatyaMas" onSelect={() => picked.push('SatyaMas')} />
    </MenuSub>
    <MenuItem id="preview" testId="preview" label="Browser" description="  " onSelect={() => {}} />
  </Menu></ThemeProvider>)
  return { ...h, picked }
}

test('a layout hover-leave inside the parent does not close the clicked machine submenu', async () => {
  const h = menuHarness()
  try {
    h.fire(h.find('remote'), { eventType: 'mouseMove', ...point })
    // Real native hover reconciliation reports a leave without pointer movement,
    // after the original move. The old 50ms heuristic treats this as an exit.
    await Bun.sleep(20)
    h.fire(h.find('root-menu'), { eventType: 'mouseLeave', ...point })
    h.fire(h.find('remote'), { eventType: 'click', ...point })
    await pause()
    expect(h.find('remote-menu')).toBeDefined()
    h.fire(h.find('satya'), { eventType: 'click', x: 400, y: 100 })
    expect(h.picked).toEqual(['SatyaMas'])
  } finally { h.close() }
})

test('entering the submenu keeps it open; leaving the whole tree closes it', async () => {
  const h = menuHarness()
  try {
    h.fire(h.find('remote'), { eventType: 'click', ...point })
    h.fire(h.find('root-menu'), { eventType: 'mouseLeave', x: 400, y: 100 })
    await pause()
    expect(h.find('remote-menu')).toBeDefined()
    h.fire(h.find('remote-menu'), { eventType: 'mouseLeave', x: 600, y: 400 })
    await pause()
    expect(h.find('remote-menu')).toBeUndefined()
  } finally { h.close() }
})

const LONG_BRANCH_NOTICE =
  'This thread last ran on toco-credit/TOCOLARK-XXX/toco-credit-refund-disbursement-ui-v2 → now on toco-credit/TOCOLARK-2241/tarik-dana-mandiri. Sending resumes it on toco-credit/TOCOLARK-2241/tarik-dana-mandiri.'

test('tipLayout caps wide tooltips, wraps lines, and preserves compact single-line labels', () => {
  const short = tipLayout('Copy table')
  expect(short.wraps).toBe(false)
  expect(short.width).toBeLessThan(160)
  expect(short.height).toBe(27)

  const long = tipLayout(LONG_BRANCH_NOTICE)
  expect(long.wraps).toBe(true)
  expect(long.width).toBeLessThanOrEqual(TIP_MAX_WIDTH)
  expect(long.height).toBeGreaterThan(27)

  const multiline = tipLayout('First line\nSecond longer line')
  expect(multiline.wraps).toBe(true)
  expect(multiline.width).toBe(tipLayout('Second longer line').width)
  expect(multiline.height).toBeGreaterThan(27)
})

test('Tip forwards rootStyle, wraps long tooltips inside the window, and keeps short labels nowrap', () => {
  const h = harness({ windowSize: { width: 320, height: 600 } })
  try {
    h.render(
      <ThemeProvider>
        <Tip label={LONG_BRANCH_NOTICE} open rootStyle={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <div testId="tip-trigger" />
        </Tip>
      </ThemeProvider>,
    )
    const wrapper = h.parent(h.find('tip-trigger'))!
    expect(h.styles.get(wrapper)).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 })

    const tooltip = h.find('tooltip')
    expect(tooltip).toBeDefined()
    expect(h.styles.get(tooltip)).toMatchObject({ maxWidth: 304 })

    const labelNode = (h.children.get(tooltip) ?? []).find(id => h.types.get(id) === 'text')!
    expect(h.styles.get(labelNode)).toMatchObject({ whiteSpace: 'normal', flexShrink: 1, minWidth: 0, maxWidth: 286 })

    h.render(
      <ThemeProvider>
        <Tip label="Copy table" open>
          <div testId="tip-trigger" />
        </Tip>
      </ThemeProvider>,
    )
    const compactTooltip = h.find('tooltip')
    expect(h.styles.get(compactTooltip)?.maxWidth).toBeUndefined()
    const compactLabel = (h.children.get(compactTooltip) ?? []).find(id => h.types.get(id) === 'text')!
    expect(h.styles.get(compactLabel)).toMatchObject({ whiteSpace: 'nowrap' })
  } finally { h.close() }
})

test('Tip centers on measured wrapper bounds when size is omitted', () => {
  const h = harness({
    windowSize: { width: 1200, height: 800 },
    getBounds: (_id, _custom, ch) =>
      ch.some(c => h.custom.get(c)?.testId === 'wide-trigger') ? { x: 100, y: 500, width: 680, height: 32 } : null,
  })
  try {
    h.render(
      <ThemeProvider>
        <Tip label={LONG_BRANCH_NOTICE} side="top">
          <div testId="wide-trigger" tabIndex={0} />
        </Tip>
      </ThemeProvider>,
    )
    h.fire(h.find('wide-trigger'), { eventType: 'focus' })
    const tooltip = h.find('tooltip')
    expect(tooltip).toBeDefined()
    const anchored = h.parent(h.parent(tooltip)!)!
    expect(h.types.get(anchored)).toBe('anchored')
    expect(h.custom.get(anchored)?.offset).toEqual({ x: Math.round((680 - tipLayout(LONG_BRANCH_NOTICE).width) / 2), y: 0 })
  } finally { h.close() }
})

test('a context menu and its submenu cap at the window width less the snap margin in a narrow window', async () => {
  const h = harness({ windowSize: { width: 320, height: 600 } })
  const longLabel = 'A very long localized context menu label that would push the border off screen'
  try {
    h.render(<ThemeProvider><ContextMenu at={{ x: 300, y: 40 }} width={320} testId="narrow-menu" onClose={() => {}}>
      <MenuItem id="long" testId="long" label={longLabel} onSelect={() => {}} />
      <MenuSub id="wide" testId="wide" label="More actions" width={400}>
        <MenuItem id="nested" testId="nested" label={longLabel} onSelect={() => {}} />
      </MenuSub>
    </ContextMenu></ThemeProvider>)
    // 320px window less the 8px snap margin on each side; the 320px minimum shrinks with the cap.
    expect(h.styles.get(h.find('narrow-menu'))).toMatchObject({ maxWidth: 304, minWidth: 304 })
    const labelNode = h.parent(h.walk().find(id => h.words.get(id) === longLabel)!)!
    expect(h.styles.get(labelNode)).toMatchObject({ whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', minWidth: 0, flexShrink: 1 })
    h.fire(h.find('wide'), { eventType: 'click', x: 100, y: 80 })
    await pause()
    expect(h.styles.get(h.find('wide-menu'))).toMatchObject({ width: 304, minWidth: 304, maxWidth: 304 })
  } finally { h.close() }
})

test('a context menu that already fits keeps its width in a wide window', () => {
  const h = harness({ windowSize: { width: 1200, height: 800 } })
  try {
    h.render(<ThemeProvider><ContextMenu at={{ x: 40, y: 40 }} testId="wide-menu" onClose={() => {}}>
      <MenuItem id="copy" testId="copy" label="Copy" onSelect={() => {}} />
    </ContextMenu></ThemeProvider>)
    expect(h.styles.get(h.find('wide-menu'))).toMatchObject({ minWidth: 192, maxWidth: 1184 })
    expect(h.styles.get(h.find('wide-menu'))?.width).toBeUndefined()
  } finally { h.close() }
})

test('a described row exposes its capped description as its accessible description; a blank one renders undescribed', () => {
  const h = menuHarness()
  try {
    const described = h.props('terminal')!
    expect(described.role).toBe('menuitem')
    expect(described['aria-label']).toBe('New terminal')
    expect(described['aria-description'].length).toBe(MENU_DESCRIPTION_LIMIT)
    expect(described['aria-description'].endsWith('…')).toBe(true)
    const plain = h.props('preview')!
    expect(plain.role).toBeUndefined()
    expect(plain['aria-label']).toBeUndefined()
    expect(plain['aria-description']).toBeUndefined()
  } finally { h.close() }
})

test('a checked row exposes its checked state even without a description', async () => {
  // The app registers these at startup when the native build reports extended aria (`native/local-build.ts`).
  const { UNIVERSAL_PROPS } = await import('@gpuix/native/host')
  ;(UNIVERSAL_PROPS as Set<string>).add('aria-checked').add('aria-disabled')
  const h = harness()
  try {
    h.render(<ThemeProvider><Menu testId="root" open trigger={() => <div />}>
      <MenuItem id="dark" testId="dark" label="Dark" checked onSelect={() => {}} />
      <MenuItem id="light" testId="light" label="Light" checked={false} disabled onSelect={() => {}} />
      <MenuItem id="mute" testId="mute" label="Mute page" checked keepOpen onSelect={() => {}} />
    </Menu></ThemeProvider>)
    expect(h.props('dark')).toMatchObject({ role: 'menuitemradio', 'aria-label': 'Dark', 'aria-checked': true })
    expect(h.props('dark')!['aria-description']).toBeUndefined()
    expect(h.props('light')).toMatchObject({ role: 'menuitemradio', 'aria-label': 'Light', 'aria-checked': false, 'aria-disabled': true })
    expect(h.props('mute')).toMatchObject({ role: 'menuitemcheckbox', 'aria-label': 'Mute page', 'aria-checked': true })
  } finally { h.close() }
})

test('menuDescription keeps a short line, collapses whitespace, and drops a blank one', () => {
  expect(menuDescription('Copy full path')).toBe('Copy full path')
  expect(menuDescription('  Opens\n  a shell  ')).toBe('Opens a shell')
  expect(menuDescription('   ')).toBeUndefined()
  expect(menuDescription(undefined)).toBeUndefined()
  expect(menuDescription('x'.repeat(MENU_DESCRIPTION_LIMIT))).toHaveLength(MENU_DESCRIPTION_LIMIT)
  expect(menuDescription('x'.repeat(MENU_DESCRIPTION_LIMIT + 1))).toBe(`${'x'.repeat(MENU_DESCRIPTION_LIMIT - 1)}…`)
})

test('only the bare Right arrow opens a submenu and only the bare Left arrow leaves it', () => {
  const h = menuHarness()
  try {
    const root = h.find('root-menu')
    h.fire(root, { eventType: 'keyDown', key: 'down' })
    h.fire(root, { eventType: 'keyDown', key: 'down' })
    h.fire(root, { eventType: 'keyDown', key: 'right', modifiers: { alt: true } })
    expect(h.find('remote-menu')).toBeUndefined()
    h.fire(root, { eventType: 'keyDown', key: 'right' })
    expect(h.find('remote-menu')).toBeDefined()
    h.fire(root, { eventType: 'keyDown', key: 'left', modifiers: { alt: true } })
    expect(h.find('remote-menu')).toBeDefined()
    h.fire(root, { eventType: 'keyDown', key: 'left' })
    expect(h.find('remote-menu')).toBeUndefined()
  } finally { h.close() }
})

test('a long menu caps at about twelve rows and scrolls, opens on its checked choice, and arrows reveal the active row', async () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><Menu testId="long" open trigger={() => <div />}>
      {Array.from({ length: 30 }, (_, i) => (
        <MenuItem key={i} id={`row-${i}`} testId={`row-${i}`} label={`Row ${i}`} checked={i === 20} onSelect={() => {}} />
      ))}
    </Menu></ThemeProvider>)
    expect(h.styles.get(h.find('long-menu'))).toMatchObject({ maxHeight: 335, overflowY: 'scroll', overflowX: 'hidden' })
    // Opened on the current choice, not the top.
    expect(h.revealed).toEqual([h.find('row-20')])
    const root = h.find('long-menu')
    h.fire(root, { eventType: 'keyDown', key: 'down' })
    h.fire(root, { eventType: 'keyDown', key: 'down' })
    expect(h.revealed.slice(1)).toEqual([h.find('row-0'), h.find('row-1')])
    h.fire(root, { eventType: 'keyDown', key: 'up' })
    expect(h.revealed.at(-1)).toBe(h.find('row-0'))
    // Arrowing during the opening repeats takes over: no late scroll back to the checked row.
    await Bun.sleep(250)
    expect(h.revealed).toEqual([h.find('row-20'), h.find('row-0'), h.find('row-1'), h.find('row-0')])
  } finally { h.close() }
})

test('a context menu caps taller than a menu, and a short window shrinks both caps', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><ContextMenu at={{ x: 40, y: 40 }} testId="ctx" onClose={() => {}}>
      <MenuItem id="copy" label="Copy" onSelect={() => {}} />
    </ContextMenu></ThemeProvider>)
    expect(h.styles.get(h.find('ctx'))).toMatchObject({ maxHeight: 439, overflowY: 'scroll' })
  } finally { h.close() }
  const short = harness({ windowSize: { width: 1200, height: 300 } })
  try {
    short.render(<ThemeProvider><Menu testId="short" open trigger={() => <div />}>
      <MenuItem id="copy" label="Copy" onSelect={() => {}} />
    </Menu></ThemeProvider>)
    expect(short.styles.get(short.find('short-menu'))).toMatchObject({ maxHeight: 284 })
  } finally { short.close() }
})

test('a submenu caps and scrolls by default, keeps an explicit taller cap, and opens on its checked choice', async () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><Menu testId="root" open trigger={() => <div />}>
      <MenuSub id="tags" testId="tags" label="Tag" hint="work">
        {Array.from({ length: 30 }, (_, i) => (
          <MenuItem key={i} id={`tag-${i}`} testId={`tag-${i}`} label={`tag-${i}`} checked={i === 25} onSelect={() => {}} />
        ))}
      </MenuSub>
      <MenuSub id="events" testId="events" label="Events" maxHeight={360}>
        <MenuItem id="event" label="Event" onSelect={() => {}} />
      </MenuSub>
    </Menu></ThemeProvider>)
    h.fire(h.find('tags'), { eventType: 'click', x: 100, y: 80 })
    await pause()
    expect(h.styles.get(h.find('tags-menu'))).toMatchObject({ maxHeight: 335, overflowY: 'scroll' })
    // The open scroll repeats while the panel settles, always to the checked tag.
    expect(h.revealed.length).toBeGreaterThan(1)
    expect(new Set(h.revealed)).toEqual(new Set([h.find('tag-25')]))
    h.fire(h.find('events'), { eventType: 'click', x: 100, y: 110 })
    await pause()
    // The explicit cap named the rows' height; the panel adds its padding and border back.
    expect(h.styles.get(h.find('events-menu'))).toMatchObject({ maxHeight: 370 })
  } finally { h.close() }
})

test('a picker caps and scrolls, opens on its check-marked choice, and arrows reveal the active row', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><PickerMenu testId="pick" trigger={() => <div />}>
      <PickerItem id="toggle" testId="toggle" keepOpen onSelect={() => {}}>
        <div>Toggle</div>
        <CheckMark color="#000" visible />
      </PickerItem>
      {Array.from({ length: 30 }, (_, i) => (
        <PickerItem key={i} id={`opt-${i}`} testId={`opt-${i}`} onSelect={() => {}}>
          <div>{`Option ${i}`}</div>
          <CheckMark color="#000" visible={i === 18} />
        </PickerItem>
      ))}
    </PickerMenu></ThemeProvider>)
    h.fire(h.find('pick'), { eventType: 'click' })
    expect(h.styles.get(h.find('pick-menu'))).toMatchObject({ maxHeight: 335, overflowY: 'scroll', overflowX: 'hidden' })
    // The checked keepOpen toggle is not the choice; the list opens on the check-marked option.
    expect(h.revealed).toEqual([h.find('opt-18')])
    h.fire(h.find('pick-menu'), { eventType: 'keyDown', key: 'down' })
    expect(h.revealed.at(-1)).toBe(h.find('toggle'))
  } finally { h.close() }
})

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ReactNode } from 'react'
import type { HarnessUpdate } from '../../../../packages/koko-client/src/types.ts'
import { receive } from '../harnessUpdates/store.tsx'
import { controlsFor } from '../kit/controls.ts'
import { materialFor, over, THEMES } from '../theme.ts'
import { ThemeProvider, ThemeScope } from '../ui.tsx'
import * as app from '../state.ts'
import * as updates from './update.ts'
import { gargantuaVoidBg } from '../onboarding/Gargantua.tsx'
import { ArtworkClose, RailDaemonWarning, RailUpdateButton, ReleaseArtwork } from './UpdateSurface.tsx'

type Variant = keyof typeof THEMES

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

function parseRgb(color: string): [number, number, number] {
  const c = color.trim()
  if (c.startsWith('#')) {
    const h = c.slice(1)
    const full = h.length <= 4 ? [...h].map((x) => x + x).join('') : h
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)]
  }
  const m = c.match(/^rgba?\(([^)]+)\)$/)
  if (!m) throw Error(`Unsupported color: ${color}`)
  const [r = 0, g = 0, b = 0] = m[1]!.split(/[\s,/]+/).filter(Boolean).map(Number)
  return [r, g, b]
}

function luminance(color: string): number {
  const [r, g, b] = parseRgb(color).map((channel) => {
    const v = channel / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = luminance(fg)
  const l2 = luminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function harness() {
  const tags = new Map<number, string>()
  const texts = new Map<number, string>()
  const children = new Map<number, number[]>()
  const custom = new Map<number, Record<string, any>>()
  const styles = new Map<number, Record<string, any>>()
  let rootId = 0
  const detach = (id: number) => {
    for (const list of children.values()) {
      const at = list.indexOf(id)
      if (at >= 0) list.splice(at, 1)
    }
  }
  const drop = (id: number) => {
    detach(id)
    tags.delete(id)
    texts.delete(id)
    children.delete(id)
    custom.delete(id)
    styles.delete(id)
  }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { tags.set(id, a); children.set(id, []); custom.set(id, {}); styles.set(id, {}) }
        else if (op === 'setText') texts.set(id, String(a ?? ''))
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'setStyle') styles.set(id, a ?? {})
        else if (op === 'appendChild') { detach(a); children.get(id)!.push(a) }
        else if (op === 'insertBefore') { detach(a); const list = children.get(id)!; const at = list.indexOf(b); list.splice(at < 0 ? list.length : at, 0, a) }
        else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') { drop(id); gone.push(id) }
        else if (op === 'setRoot') rootId = id
      }
      return gone
    },
    getElementBounds: () => null,
    getWindowSize: () => ({ width: 1280, height: 900 }),
    getMotionCapabilities: () => ({ rotate: true, physicalSprings: true, paintClip: true }),
    focusElement() {},
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    addLayoutObserver: () => 1,
    removeLayoutObserver() {},
    isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => {
    out.push(id)
    for (const child of children.get(id) ?? []) walk(child, out)
    return out
  }
  return {
    close: () => { flushSync(() => root.render(null)) },
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find((id) => custom.get(id)?.testId === testId),
    props: (id: number) => custom.get(id) ?? {},
    style: (id: number) => styles.get(id) ?? {},
    text: (id: number) => texts.get(id),
    descendants: (id: number, tag?: string) => walk(id).slice(1).filter((cid) => !tag || tags.get(cid) === tag),
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

let active: ReturnType<typeof harness> | null = null

afterEach(() => {
  active?.close()
  active = null
  receive([])
})

function seedUpdate(patch: Partial<HarnessUpdate> = {}) {
  receive([{
    kind: 'claude-code',
    status: 'current',
    message: '',
    version: '1.0.0',
    latest_version: '2.0.0',
    update_available: true,
    checked_at: null,
    ...patch,
  }])
}

function mount(variant: Variant) {
  const h = harness()
  active = h
  h.render(<ThemeProvider><ThemeScope theme={THEMES[variant]}><RailUpdateButton /></ThemeScope></ThemeProvider>)
  return h
}

describe('RailUpdateButton', () => {
  test('shows the older local daemon even without updates and clears on reconnect', () => {
    const previous = app.getState().status
    const state = spyOn(updates, 'useAppUpdate').mockImplementation(select =>
      select({ ...updates.getAppUpdate(), appVersion: '0.5.4' }))
    let version = '0.5.3'
    const client = spyOn(app, 'getClient').mockImplementation(() =>
      ({ info: { version } } as ReturnType<typeof app.getClient>))
    try {
      app.set({ status: 'open' })
      const h = harness()
      active = h
      const render = () => h.render(<ThemeProvider><div><RailDaemonWarning /><RailUpdateButton /></div></ThemeProvider>)
      render()
      expect(h.find('rail-update')).toBeUndefined()
      const warning = h.find('rail-daemon-warning')!
      expect(h.props(warning)['aria-label']).toBe('Daemon v0.5.3 needs a restart to match Koko v0.5.4.')
      seedUpdate()
      render()
      h.fire(h.find('rail-daemon-warning')!, { eventType: 'keyDown', key: 'enter' })
      expect(h.find('rail-daemon-details')).toBeDefined()
      expect(h.find('rail-update-card')).toBeUndefined()
      expect(h.props(h.find('rail-update')!)['aria-label']).toBe('Updates available')
      for (version of ['0.5.4', '0.5.5', 'unknown']) {
        render()
        expect(h.find('rail-daemon-warning')).toBeUndefined()
        expect(h.props(h.find('rail-update')!)['aria-label']).toBe('Updates available')
      }
    } finally {
      client.mockRestore()
      state.mockRestore()
      app.set({ status: previous })
    }
  })

  test('explains a coordinated restart and disables repeat installs while waiting', () => {
    const check = spyOn(updates, 'canCheckForUpdates').mockReturnValue(true)
    const state = spyOn(updates, 'useAppUpdate').mockImplementation(select =>
      select({ ...updates.getAppUpdate(), version: '0.3.11', phase: 'installing', waitingForIdle: true }))
    try {
      const h = mount('dark')
      h.fire(h.find('rail-update')!, { eventType: 'keyDown', key: 'enter' })
      const install = h.props(h.find('rail-update-install')!)
      expect(install['aria-label']).toBe('Waiting for running tasks to finish…')
      expect(install.tabIndex).toBe(-1)
    } finally {
      state.mockRestore()
      check.mockRestore()
    }
  })

  test.each(['dark', 'light'] as const)('uses readable Direction C tokens in %s theme', (variant) => {
    seedUpdate()
    const h = mount(variant)
    const theme = THEMES[variant]
    const c = controlsFor(theme)
    const button = h.find('rail-update')
    expect(button).toBeDefined()
    expect(h.props(button!).tabIndex).toBe(0)
    expect(h.props(button!)['aria-expanded']).toBe(false)
    expect(h.style(button!).backgroundColor).toBe(c.primary.bg)
    expect(h.style(button!).backgroundColor).not.toBe(theme.link)

    const glyphs = [...h.descendants(button!, 'svg'), ...h.descendants(button!, 'img')]
    expect(glyphs).toHaveLength(1)
    if (h.descendants(button!, 'svg').length) expect(h.style(glyphs[0]!).color).toBe(c.primary.fg)

    const surface = over(c.primary.bg, materialFor(variant, 'none', 100).frame)
    expect(contrastRatio(c.primary.fg, surface)).toBeGreaterThanOrEqual(3.5)
  })

  test('toggles the update card with keyboard and updates open background', () => {
    seedUpdate()
    const h = mount('dark')
    const c = controlsFor(THEMES.dark)
    expect(h.find('rail-update-card')).toBeUndefined()

    h.fire(h.find('rail-update')!, { eventType: 'keyDown', key: 'enter' })
    const opened = h.find('rail-update')!
    expect(h.find('rail-update-card')).toBeDefined()
    expect(h.props(opened)['aria-expanded']).toBe(true)
    expect(h.style(opened).backgroundColor).toBe(c.primary.hover)

    h.fire(opened, { eventType: 'keyDown', key: 'space' })
    const closed = h.find('rail-update')!
    expect(h.find('rail-update-card')).toBeUndefined()
    expect(h.props(closed)['aria-expanded']).toBe(false)
    expect(h.style(closed).backgroundColor).toBe(c.primary.bg)
  })

  test('shows a spinner in primary.fg while a harness update is active', () => {
    seedUpdate({ status: 'updating' })
    const h = mount('dark')
    const c = controlsFor(THEMES.dark)
    const button = h.find('rail-update')!
    const svgs = h.descendants(button, 'svg')
    expect(svgs.length).toBeGreaterThan(0)
    for (const svg of svgs) expect(h.style(svg).color).toBe(c.primary.fg)
    expect(svgs.some((svg) => String(h.props(svg).source).includes('<circle'))).toBe(true)
  })
})

describe('ReleaseArtwork and ArtworkClose', () => {
  test.each([
    ['dark', false],
    ['dark', true],
    ['light', false],
    ['light', true],
  ] as const)('renders animated Gargantua banner with no img in %s theme (compact=%s)', (variant, compact) => {
    const h = harness()
    active = h
    h.render(<ThemeProvider><ThemeScope theme={THEMES[variant]}><ReleaseArtwork compact={compact} /></ThemeScope></ThemeProvider>)
    const bannerId = compact ? 'release-artwork-compact' : 'release-artwork'
    const banner = h.find(bannerId)
    expect(banner).toBeDefined()
    expect(h.descendants(banner!, 'div')).toHaveLength(4)
    expect(h.descendants(banner!, 'text').filter((id) => h.text(id) !== undefined)).toHaveLength(4)
    expect(h.descendants(banner!, 'img')).toHaveLength(0)
  })

  test.each(['dark', 'light'] as const)('renders Koko svg and zero imgs across ReleaseArtwork wrapper in %s theme', (variant) => {
    const h = harness()
    active = h
    h.render(
      <ThemeProvider>
        <ThemeScope theme={THEMES[variant]}>
          <div testId="wrapper">
            <ReleaseArtwork />
          </div>
        </ThemeScope>
      </ThemeProvider>,
    )
    const wrapper = h.find('wrapper')!
    expect(h.descendants(wrapper, 'img')).toHaveLength(0)
    expect(h.descendants(wrapper, 'svg').length).toBeGreaterThanOrEqual(2)
  })

  test.each(['dark', 'light'] as const)('ArtworkClose keeps readable contrast on %s Gargantua void', (variant) => {
    const h = harness()
    active = h
    h.render(<ThemeProvider><ThemeScope theme={THEMES[variant]}><ArtworkClose testId="close-btn" label="Close" onClick={() => {}} /></ThemeScope></ThemeProvider>)
    const btn = h.find('close-btn')!
    const btnBg = over(h.style(btn).backgroundColor, gargantuaVoidBg(variant))
    const icon = h.descendants(btn, 'svg')[0] ?? h.descendants(btn, 'img')[0]
    expect(icon).toBeDefined()
    const iconColor = h.style(icon!).color
    expect(contrastRatio(iconColor, btnBg)).toBeGreaterThanOrEqual(4.5)
  })
})

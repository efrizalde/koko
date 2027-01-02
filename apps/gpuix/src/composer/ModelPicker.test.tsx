// Issue #218: the model picker's search field refocuses on any click in its box, and a large catalog's list is a native
// virtual list whose rows keep their output while the search changes and which follows the arrow keys.
import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useState, type ReactNode } from 'react'
import type { ProviderModel, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import type { ModelPickerProps } from './ModelPicker.tsx'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
// Load the store and picker only after the native visibility mock is installed.
const { getData, patch } = await import('./store.ts')
const { ModelPicker } = await import('./ModelPicker.tsx')
const { TextField } = await import('../kit/Field.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

/** Records the element tree (types, test ids, text) and the renderer calls under test, and delivers events. */
function harness() {
  const children = new Map<number, number[]>(), custom = new Map<number, Record<string, any>>(), types = new Map<number, string>(), words = new Map<number, string>()
  const focused: number[] = [], scrolled: [number, number, number | undefined][] = []
  let rootId = 0, created = 0
  const detach = (id: number) => { for (const list of children.values()) { const at = list.indexOf(id); if (at >= 0) list.splice(at, 1) } }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { children.set(id, []); custom.set(id, {}); types.set(id, a); created++ }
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
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
    focusElement: (id: number) => { focused.push(id) },
    scrollToItem: (id: number, index: number, offset?: number) => { scrolled.push([id, index, offset]) },
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  const parent = (id: number) => [...children.entries()].find(([, list]) => list.includes(id))?.[0]
  return {
    renderer, focused, scrolled, types, children, custom,
    created: () => created,
    /** Everything on screen, as one string. */
    text: () => walk(rootId).map((id) => words.get(id) ?? custom.get(id)?.text ?? '').filter(Boolean).join(' '),
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId),
    parent,
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

test('a click on the field box focuses its input even after the input reported focus', () => {
  const h = harness()
  h.render(<ThemeProvider><TextField testId="field" label="Search" value="" onChange={() => {}} /></ThemeProvider>)
  const input = h.find('field')!
  // The shell is the input wrapper's parent: <shell><wrapper><input/></wrapper></shell>.
  const shell = h.parent(h.parent(input)!)!
  h.fire(input, { eventType: 'focus' })
  // Off macOS the blur from the press can arrive after the click: the click must still ask for focus.
  h.fire(shell, { eventType: 'click' })
  expect(h.focused).toEqual([input])
  h.fire(input, { eventType: 'blur' })
  h.fire(shell, { eventType: 'click' })
  expect(h.focused).toEqual([input, input])
})

const catalog = (count: number): ProviderModel[] => Array.from({ length: count }, (_, i) => ({
  id: `${['anthropic', 'openai', 'google'][i % 3]}/model-${i}`, display_name: `Model ${i}`, provider: ['anthropic', 'openai', 'google'][i % 3],
  ...(i % 2 ? { description: `Model ${i} description` } : {}),
}))
const picker = (models: ProviderModel[], accountTip?: string) => {
  const providers: ProviderStatus[] = [{ kind: 'opencode', display_name: 'OpenCode', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, models, instances: ['default'] }]
  return (
    <ThemeProvider>
      <ModelPicker provider={{ kind: 'opencode', instance: 'default' }} providers={providers} model={models[0]!.id} canPickModel canPickProvider={false} canReload={false}
        loading={false} busy={false} accounts={[]} onModelChange={async () => true} onEffortChange={async () => true} onProviderChange={async () => true}
        onReload={() => {}} accountTip={accountTip} label={() => null} />
    </ThemeProvider>
  )
}
const open = (h: ReturnType<typeof harness>, models: ProviderModel[]) => {
  h.render(picker(models))
  h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  return { search: h.find('model-search')!, list: h.find('model-list')! }
}

test('the account tip appears on focus and leaves the picker clickable', () => {
  const h = harness()
  const account = 'work@example.com'
  h.render(picker(catalog(6), account))
  const trigger = h.find('model-picker')!
  expect(h.text()).not.toContain(account)
  expect(h.custom.get(trigger)?.['aria-label']).toContain(account)
  h.fire(trigger, { eventType: 'focus' })
  expect(h.text()).toContain(account)
  h.fire(trigger, { eventType: 'mouseDown' })
  h.fire(trigger, { eventType: 'click' })
  expect(h.find('model-picker-panel')).toBeDefined()
  expect(h.find('tooltip')).toBeUndefined()
  h.render(null)
})

test('a large catalog lists its models in a native virtual list; a small one keeps the scroll box', () => {
  const small = harness()
  expect(small.types.get(open(small, catalog(6)).list)).toBe('div')
  const large = harness()
  const { list } = open(large, catalog(600))
  expect(large.types.get(list)).toBe('virtual-list')
  // Top padding, a header and six rows per backend (sections preview), "Show more" per backend, bottom padding.
  expect(large.children.get(list)!.length).toBe(1 + 3 * (1 + 6 + 1) + 1)
})

test('onRegisterOpen exposes an opener that opens the model picker panel', () => {
  const h = harness()
  let opener: (() => void) | undefined
  let opened = 0
  const models = catalog(3)
  const providers: ProviderStatus[] = [{ kind: 'antigravity', display_name: 'Antigravity', available: true, supported_permission_modes: ['full-access'], supports_fork: false, supports_model_switch: true, models, instances: ['default'] }]
  h.render(
    <ThemeProvider>
      <ModelPicker provider={{ kind: 'antigravity', instance: 'default' }} providers={providers} model={models[0]!.id} canPickModel canPickProvider={false} canReload={false}
        loading={false} busy={false} accounts={[]} onOpenChange={(open) => { if (open) opened++ }}
        onRegisterOpen={(open) => { opener = open; return () => { opener = undefined } }}
        onModelChange={async () => true} onEffortChange={async () => true} onProviderChange={async () => true}
        onReload={() => {}} label={() => null} />
    </ThemeProvider>,
  )
  expect(h.find('model-picker-panel')).toBeUndefined()
  expect(opener).toBeDefined()
  flushSync(() => opener!())
  expect(h.find('model-picker-panel')).toBeDefined()
  expect(opened).toBe(1)
})

test('a thread that already ran names its account and offers no defaults to follow', () => {
  const providers: ProviderStatus[] = [{ kind: 'claude-code', display_name: 'Claude Code', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, models: catalog(3), instances: ['default', 'work'] }]
  const account = (instance: string, name: string) => ({ provider: { kind: 'claude-code' as const, instance }, name, status: 'signed_in' as const, is_default: instance === 'default', projects: [], managed: true, can_sign_out: true })
  const panel = (kept: boolean, followsDefaults: boolean) => {
    const h = harness()
    h.render(
      <ThemeProvider>
        <ModelPicker provider={{ kind: 'claude-code', instance: 'work' }} providers={providers} canPickModel canPickProvider={false} canReload={false} loading={false} busy={false}
          accounts={[account('default', 'CLI account'), account('work', 'Work')]} accountInstance="work" accountFollowsDefaults={followsDefaults} accountKept={kept}
          onModelChange={async () => true} onEffortChange={async () => true} onProviderChange={async () => true} onReload={() => {}} label={() => null} />
      </ThemeProvider>,
    )
    h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
    h.fire(h.find('model-picker')!, { eventType: 'click' })
    return h.text()
  }
  expect(panel(true, true)).toContain('This thread uses Work')
  expect(panel(true, true)).not.toContain('Following defaults')
  expect(panel(true, false)).not.toContain('Follow defaults')
  // Not run yet: as before.
  expect(panel(false, true)).toContain('Following defaults · Work')
  expect(panel(false, false)).toContain('Follow defaults')
})

test('browsing another harness is temporary until a model is picked', () => {
  const h = harness()
  const providers: ProviderStatus[] = [
    { kind: 'omp', display_name: 'Oh My Pi', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, instances: ['default'], models: [{ id: 'openai-codex/gpt-6.2-sol', display_name: 'GPT-6.2 Sol' }] },
    { kind: 'claude-code', display_name: 'Claude Code', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, instances: ['default', 'work'], models: [{ id: 'sonnet', display_name: 'Sonnet' }] },
  ]
  const accounts = (['default', 'work'] as const).map((instance) => ({
    provider: { kind: 'claude-code' as const, instance }, name: instance, status: 'signed_in' as const,
    is_default: instance === 'default', projects: [], managed: true, can_sign_out: true,
  }))
  const selections: Parameters<ModelPickerProps['onProviderChange']>[] = []
  h.render(
    <ThemeProvider>
      <ModelPicker provider={{ kind: 'omp', instance: 'default' }} providers={providers} model="openai-codex/gpt-6.2-sol" effort="high"
        canPickModel canPickProvider canReload={false} loading={false} busy={false} accounts={accounts}
        onModelChange={async () => { throw new Error('Browsing Claude must not change the OMP model') }}
        onEffortChange={async () => { throw new Error('Browsing Claude must not change the OMP effort') }}
        onProviderChange={async (...selection) => { selections.push(selection); return true }}
        onReload={() => {}} label={() => null} />
    </ThemeProvider>,
  )
  const trigger = () => {
    h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
    h.fire(h.find('model-picker')!, { eventType: 'click' })
  }
  for (const dismiss of ['escape', 'trigger']) {
    trigger()
    expect(h.find('model-row-openai-codex/gpt-6.2-sol')).toBeDefined()
    h.fire(h.find('model-tab-claude-code:work')!, { eventType: 'click' })
    expect(h.find('model-row-sonnet')).toBeDefined()
    expect(h.find('model-row-custom')).toBeUndefined()
    expect(selections).toEqual([])
    if (dismiss === 'escape') h.fire(h.find('model-search')!, { eventType: 'keyDown', key: 'escape' })
    else trigger()
    expect(h.custom.get(h.find('model-picker')!)?.['aria-expanded']).toBe(false)
  }
  trigger()
  h.fire(h.find('model-tab-claude-code:work')!, { eventType: 'click' })
  h.fire(h.find('model-row-sonnet')!, { eventType: 'click' })
  expect(selections).toEqual([[{ kind: 'claude-code', instance: 'work' }, { model: 'sonnet', effort: undefined, pinAccount: true }]])
})

test('search results are one item each in the virtual list, and rows that stay listed are not rebuilt', () => {
  const h = harness()
  const { search, list } = open(h, catalog(600))
  h.fire(search, { eventType: 'change', value: 'model 1' })
  const items = h.children.get(list)!.length
  // 150 results (the cap) in three backend sections, the cap note, two paddings.
  expect(items).toBe(2 + 3 + 150 + 1)
  const before = h.created()
  // Every keystroke rebuilds the list's rows; the same results (a trailing space) must not create a single element.
  h.fire(search, { eventType: 'change', value: 'model 1 ' })
  expect(h.children.get(list)!.length).toBe(items)
  expect(h.created() - before).toBe(0)
})

test('hover and arrows share the active result without revisiting unrelated models, and search resets it', () => {
  const h = harness()
  let reads = 0
  const models = catalog(180)
  const id = models[3]!.id
  models[3] = { ...models[3]!, get id() { reads++; return id } }
  const picks: string[] = []
  const providers: ProviderStatus[] = [{ kind: 'opencode', display_name: 'OpenCode', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, models, instances: ['default'] }]
  h.render(
    <ThemeProvider>
      <ModelPicker provider={{ kind: 'opencode', instance: 'default' }} providers={providers} model={id} canPickModel canPickProvider={false} canReload={false}
        loading={false} busy={false} accounts={[]} onModelChange={async (model) => { picks.push(model); return false }} onEffortChange={async () => true}
        onProviderChange={async () => true} onReload={() => {}} label={() => null} />
    </ThemeProvider>,
  )
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  const search = h.find('model-search')!
  h.fire(search, { eventType: 'change', value: 'model' })
  reads = 0
  h.fire(h.find('model-row-anthropic/model-9')!, { eventType: 'mouseMove' })
  h.fire(search, { eventType: 'keyDown', key: 'down' })
  h.fire(search, { eventType: 'keyDown', key: 'enter' })
  expect(picks).toEqual(['anthropic/model-12'])
  expect(reads).toBe(0)
  h.fire(search, { eventType: 'change', value: 'model ' })
  h.fire(search, { eventType: 'keyDown', key: 'enter' })
  expect(picks).toEqual(['anthropic/model-12', 'anthropic/model-0'])
})

test('refreshing a browsed catalog keeps the hovered key but picks the new effort or falls back when removed', () => {
  const h = harness()
  const picks: Parameters<ModelPickerProps['onProviderChange']>[] = []
  const panel = (models: ProviderModel[]) => {
    const common = { available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, instances: ['default'] }
    return (
      <ThemeProvider>
        <ModelPicker provider={{ kind: 'omp', instance: 'default' }} providers={[
          { ...common, kind: 'omp', display_name: 'Oh My Pi', models: [] },
          { ...common, kind: 'opencode', display_name: 'OpenCode', models },
        ]} canPickModel canPickProvider canReload={false} loading={false} busy={false} accounts={[]}
          onModelChange={async () => false} onEffortChange={async () => false}
          onProviderChange={async (...choice) => { picks.push(choice); return false }} onReload={() => {}} label={() => null} />
      </ThemeProvider>
    )
  }
  const first = { id: 'first', display_name: 'First' }
  const second = { id: 'second', display_name: 'Second' }
  h.render(panel([first, second]))
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  h.fire(h.find('model-tab-opencode:default')!, { eventType: 'click' })
  const search = h.find('model-search')!
  expect(h.focused.at(-1)).toBe(search)
  h.fire(h.find('model-row-second')!, { eventType: 'mouseMove' })
  h.render(panel([first, { ...second, efforts: ['high'], default_effort: 'high' }]))
  h.fire(search, { eventType: 'keyDown', key: 'enter' })
  h.render(panel([first]))
  h.fire(search, { eventType: 'keyDown', key: 'enter' })
  expect(picks).toEqual([
    [{ kind: 'opencode', instance: 'default' }, { model: 'second', effort: 'high', pinAccount: undefined }],
    // The hovered row is gone: the cursor falls back to the first model.
    [{ kind: 'opencode', instance: 'default' }, { model: 'first', effort: undefined, pinAccount: undefined }],
  ])
})

test('Favorites keeps the same model separate for the CLI and an added account', async () => {
  const { favorites, recents } = getData()
  const h = harness()
  const accounts = ['default', 'work'].map((instance) => ({
    provider: { kind: 'codex' as const, instance }, name: instance, status: 'signed_in' as const,
    is_default: instance === 'default', projects: [], managed: true, can_sign_out: true,
  }))
  const providers: ProviderStatus[] = [{
    kind: 'codex', display_name: 'Codex', available: true, supported_permission_modes: [], supports_fork: false,
    supports_model_switch: true, instances: ['default', 'work'], models: [{ id: 'sol', display_name: 'Sol', efforts: ['low', 'high'] }],
  }]
  const picks: Parameters<ModelPickerProps['onProviderChange']>[] = []
  const work = { kind: 'codex', instance: 'work', id: 'sol', effort: 'high' }
  try {
    patch({ favorites: [{ kind: 'codex', id: 'sol', effort: 'low' }], recents: {} })
    const renderAccount = (instance: string, effort: string) => h.render(
      <ThemeProvider>
        <ModelPicker provider={{ kind: 'codex', instance }} providers={providers} model="sol" effort={effort}
          canPickModel canPickProvider canReload={false} loading={false} busy={false} accounts={accounts}
          onModelChange={async () => false} onEffortChange={async () => true}
          onProviderChange={async (...choice) => { picks.push(choice); return true }} onReload={() => {}} label={() => null} />
      </ThemeProvider>,
    )
    const toggleStar = () => h.fire(h.find('model-search')!, { eventType: 'keyDown', key: 'd', modifiers: process.platform === 'darwin' ? { cmd: true } : { ctrl: true } })
    renderAccount('work', 'high')
    h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
    h.fire(h.find('model-picker')!, { eventType: 'click' })
    toggleStar()
    expect(getData().favorites).toContainEqual(work)
    renderAccount('default', 'low')
    h.fire(h.find('model-tab-starred')!, { eventType: 'click' })
    expect(h.text()).toContain('Codex · work')
    expect(h.text()).toContain('High')
    toggleStar()
    expect(getData().favorites).toEqual([work])
    h.fire(h.find('model-row-sol')!, { eventType: 'click' })
    await Promise.resolve()
    expect(picks).toEqual([[accounts[1]!.provider, { model: 'sol', effort: 'high', pinAccount: true }]])
    expect(getData().recents).toEqual({ 'codex:work': ['sol'] })
  } finally {
    h.render(null)
    patch({ favorites, recents })
  }
})

test('removing a searched variant favorite restores its recent row without touching another account', () => {
  const { favorites, recents } = getData()
  const models = catalog(21)
  const model = models[3]!
  const variant = `${model.id}:fast`
  model.variants = [{ id: variant, params: { fast: 'on' } }]
  const other = { kind: 'opencode', instance: 'work', id: models[4]!.id }
  const h = harness()
  try {
    patch({ favorites: [{ kind: 'opencode', id: variant, effort: 'high' }, other], recents: { 'opencode:default': [model.id] } })
    const { search } = open(h, models)
    expect(h.text()).not.toContain('Recent')
    h.fire(h.find('model-tab-starred')!, { eventType: 'click' })
    expect(h.find(`model-row-${other.id}`)).toBeUndefined()
    h.fire(search, { eventType: 'change', value: 'Model 3' })
    expect(h.find(`model-row-${model.id}`)).toBeDefined()
    expect(h.text()).toContain('High')
    h.fire(search, { eventType: 'keyDown', key: 'd', modifiers: process.platform === 'darwin' ? { cmd: true } : { ctrl: true } })
    expect(getData().favorites).toEqual([other])
    expect(h.text()).toContain('No favorites match')
    h.fire(search, { eventType: 'change', value: '' })
    h.fire(h.find('model-tab-opencode:default')!, { eventType: 'click' })
    expect(h.text()).toContain('Recent')
  } finally {
    h.render(null)
    patch({ favorites, recents })
  }
})

test('a refused model stops being offered; the current one stays, disabled', async () => {
  const h = harness()
  const models: ProviderModel[] = [
    { id: 'p/current', display_name: 'Current', efforts: ['low', 'high'] },
    { id: 'p/refused', display_name: 'Refused', efforts: ['low', 'high'] },
    { id: 'p/plain', display_name: 'Plain', efforts: ['low', 'high'] },
  ]
  const providers: ProviderStatus[] = [{ kind: 'opencode', display_name: 'OpenCode', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, models, instances: ['default'] }]
  const picks: string[] = []
  const panel = (
    <ThemeProvider>
      <ModelPicker provider={{ kind: 'opencode', instance: 'default' }} providers={providers} model="p/current" effort="low" canPickModel canPickProvider={false} canReload={false}
        loading={false} busy={false} accounts={[]}
        loadRefusals={async () => ({ models: ['p/current', 'p/refused'] })}
        onModelChange={async (model) => { picks.push(model); return true }} onEffortChange={async () => true} onProviderChange={async () => true}
        onReload={() => {}} label={() => null} />
    </ThemeProvider>
  )
  h.render(panel)
  h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  // The refusal memory lands asynchronously; settle, then re-render the
  // same panel so its state (open, query) survives.
  await new Promise((resolve) => setTimeout(resolve, 0))
  h.render(panel)
  expect(h.find('model-row-p/refused')).toBeUndefined()
  expect(h.find('model-row-p/plain')).toBeDefined()
  expect(h.find('model-row-p/current')).toBeDefined()
  expect(h.text()).toContain('Not available for this agent')
  // The disabled current row cannot be picked; a plain row still can.
  h.fire(h.find('model-row-p/current')!, { eventType: 'click' })
  expect(picks).toEqual([])
  h.fire(h.find('model-row-p/plain')!, { eventType: 'click' })
  expect(picks).toEqual(['p/plain'])
})

test('refused efforts leave the slider; a refused current effort cannot be re-committed', async () => {
  const h = harness()
  const models: ProviderModel[] = [{ id: 'p/m', display_name: 'Model', efforts: ['low', 'high', 'xhigh'], default_effort: 'low' }]
  const providers: ProviderStatus[] = [{ kind: 'opencode', display_name: 'OpenCode', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, models, instances: ['default'] }]
  const committed: string[] = []
  const panel = (
    <ThemeProvider>
      <ModelPicker provider={{ kind: 'opencode', instance: 'default' }} providers={providers} model="p/m" effort="xhigh" canPickModel canPickProvider={false} canReload={false}
        loading={false} busy={false} accounts={[]}
        loadRefusals={async () => ({ efforts: [{ model: 'p/m', effort: 'xhigh' }] })}
        onModelChange={async () => true} onEffortChange={async (effort) => { committed.push(effort); return true }} onProviderChange={async () => true}
        onReload={() => {}} label={() => null} />
    </ThemeProvider>
  )
  h.render(panel)
  h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  h.render(panel)
  const slider = h.find('effort-slider')!
  expect(slider).toBeDefined()
  // Right from the refused top step commits nothing; left lands on an offered step.
  h.fire(slider, { eventType: 'keyDown', key: 'right' })
  expect(committed).toEqual([])
  h.fire(slider, { eventType: 'keyDown', key: 'left' })
  expect(committed).toEqual(['high'])
})

test('the arrow keys scroll the active row into view only when it leaves the list', () => {
  const h = harness()
  const { search, list } = open(h, catalog(600))
  h.fire(search, { eventType: 'change', value: 'model' })
  // Items 0–12 are in view (the top padding, the first header, eleven rows).
  h.fire(list, { eventType: 'visibleRange', startIndex: 0, endIndex: 13 })
  for (let i = 0; i < 5; i++) h.fire(search, { eventType: 'keyDown', key: 'down' })
  expect(h.scrolled).toEqual([])
  for (let i = 0; i < 10; i++) h.fire(search, { eventType: 'keyDown', key: 'down' })
  expect(h.scrolled.length).toBeGreaterThan(0)
  expect(h.scrolled.every(([id]) => id === list)).toBe(true)
  // Moving up past the first row in view scrolls back up, aligning it at the top.
  h.scrolled.length = 0
  h.fire(list, { eventType: 'visibleRange', startIndex: 8, endIndex: 21 })
  for (let i = 0; i < 9; i++) h.fire(search, { eventType: 'keyDown', key: 'up' })
  expect(h.scrolled.at(-1)?.[1]).toBeLessThanOrEqual(8)
})

test('a catalog without models keeps the footer while capabilities load and only offers supported changes', async () => {
  const h = harness()
  const changes: string[] = []
  const panel = (steps: string[], effort?: string) => (
    <ThemeProvider>
      <ModelPicker provider={{ kind: 'opencode', instance: 'default' }}
        providers={[{ kind: 'opencode', display_name: 'OpenCode', available: true, supported_permission_modes: [], supports_fork: false,
          supports_model_switch: true, supported_efforts: steps, models: [], instances: ['default'] }]}
        canPickModel canPickProvider={false} canReload={false} loading={!steps.length} busy={false} accounts={[]} effort={effort}
        onModelChange={async (model, next) => { changes.push(`${model}:${next ?? 'default'}`); return true }}
        onEffortChange={async next => { changes.push(next); return true }}
        onProviderChange={async () => true} onReload={() => {}} label={() => null} />
    </ThemeProvider>
  )
  h.render(panel([]))
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  for (const id of ['effort-reset', 'fast-toggle', 'effort-ultracode']) {
    expect(h.find(id)).toBeDefined()
    h.fire(h.find(id)!, { eventType: 'click' })
  }
  const slide = (key: string) => h.fire(h.find('effort-slider')!, { eventType: 'keyDown', key })
  // No tiers yet: one status line in the track's place, no dead slider.
  expect(h.find('effort-slider')).toBeUndefined()
  expect(h.find('effort-status')).toBeDefined()
  expect(h.text()).toContain('Choose a model to see its available options')
  expect(changes).toEqual([])
  const steps = ['low', 'medium', 'high', 'xhigh', 'max']
  h.render(panel(steps))
  for (const step of steps.slice(1)) {
    slide('right')
    h.render(panel(steps, step))
    await Bun.sleep(0)
    expect(changes.at(-1)).toBe(step)
    expect(!!h.find('effort-tier-burst')).toBe(step !== 'medium')
  }
  h.fire(h.find('effort-reset')!, { eventType: 'click' })
  expect(changes.at(-1)).toBe(':default')
  h.render(panel(steps))
  slide('right')
  expect(changes.at(-1)).toBe('medium')
})

test('ordinary maximum does not enable UltraCode; Fast and Reset keep the chosen effort', async () => {
  const h = harness()
  const modelBase = 'claude-opus-4-6'
  const models: ProviderModel[] = [
    {
      id: modelBase,
      is_default: true,
      display_name: 'Claude Opus 4.6',
      efforts: ['low', 'medium', 'high', 'max'],
      default_effort: 'medium',
      parameters: [
        {
          id: 'fast',
          label: 'Fast mode',
          default: 'off',
          values: [
            { value: 'off', label: 'Standard' },
            { value: 'on', label: 'Fast' },
          ],
        },
      ],
      variants: [
        { id: modelBase, params: { fast: 'off' }, efforts: ['low', 'medium', 'high', 'max'], default_effort: 'medium' },
        { id: `${modelBase}:fast`, params: { fast: 'on' }, efforts: ['low', 'medium', 'high', 'max'], default_effort: 'medium' },
      ],
    },
  ]
  const providers: ProviderStatus[] = [{
    kind: 'claude-code',
    display_name: 'Claude Code',
    available: true,
    supported_permission_modes: [],
    supports_fork: false,
    supports_model_switch: true,
    models,
    instances: ['default'],
  }]
  const events: string[] = []
  function Host() {
    const [model, setModel] = useState<string>()
    const [effort, setEffort] = useState<string>('medium')
    return (
      <ThemeProvider>
        <ModelPicker
          provider={{ kind: 'claude-code', instance: 'default' }}
          providers={providers}
          model={model}
          effort={effort}
          canPickModel
          canPickProvider={false}
          canReload={false}
          loading={false}
          busy={false}
          accounts={[]}
          onModelChange={async (m, e) => {
            events.push(`model:${m}:${e ?? ''}`)
            setModel(m)
            if (e) setEffort(e)
            return true
          }}
          onEffortChange={async (e) => {
            events.push(`effort:${e}`)
            setEffort(e)
            return true
          }}
          onProviderChange={async () => true}
          onReload={() => {}}
          label={() => null}
        />
      </ThemeProvider>
    )
  }
  h.render(<Host />)
  h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 15))
  await settle()

  // Even without an explicit model, the advertised default supports Fast.
  expect(h.find('fast-toggle')).toBeDefined()
  expect(h.find('effort-ultracode')).toBeDefined()
  h.fire(h.find('effort-reset')!, { eventType: 'click' })
  expect(events).toEqual([])
  expect(h.find('effort-tier-burst')).toBeUndefined()

  // Stepping UP triggers the tier burst choreography; stepping DOWN stays calm.
  h.fire(h.find('effort-slider')!, { eventType: 'keyDown', key: 'right' })
  await settle()
  expect(events.at(-1)).toBe('effort:high')
  expect(h.find('effort-reset')).toBeDefined()
  expect(h.find('effort-tier-burst')).toBeDefined()

  h.fire(h.find('effort-slider')!, { eventType: 'keyDown', key: 'left' })
  await settle()
  expect(events.at(-1)).toBe('effort:medium')
  expect(h.find('effort-tier-burst')).toBeUndefined()

  const before = events.slice()
  h.fire(h.find('effort-ultracode')!, { eventType: 'click' })
  await settle()
  expect(events).toEqual(before)
  expect(h.find('ultra-track')).toBeUndefined()

  // Fast toggle + compact Reset restores both fast mode and default effort.
  h.fire(h.find('fast-toggle')!, { eventType: 'click' })
  await settle()
  expect(events.at(-1)).toBe(`model:${modelBase}:fast:medium`)
  h.fire(h.find('effort-slider')!, { eventType: 'keyDown', key: 'right' })
  await settle()
  expect(h.find('effort-reset')).toBeDefined()

  h.fire(h.find('effort-reset')!, { eventType: 'click' })
  await settle()
  expect(events.at(-1)).toBe(`model:${modelBase}:medium`)
  h.fire(h.find('effort-reset')!, { eventType: 'click' })
  expect(events.filter(event => event === `model:${modelBase}:medium`)).toHaveLength(1)
})

test('a provider UltraCode switch preserves ordinary effort and remains active when the effort changes', async () => {
  const h = harness()
  const models: ProviderModel[] = [{
    id: 'base', display_name: 'Test', efforts: ['low', 'high', 'max'], default_effort: 'low',
    parameters: [{ id: 'ultra_code', label: 'UltraCode', default: 'off', values: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }] }],
    variants: [{ id: 'base', params: { ultra_code: 'off' } }, { id: 'enhanced', params: { ultra_code: 'on' } }],
  }]
  const events: string[] = []
  function Host() {
    const [model, setModel] = useState('base')
    const [effort, setEffort] = useState('low')
    return <ThemeProvider><ModelPicker provider={{ kind: 'opencode', instance: 'default' }} model={model} effort={effort}
      providers={[{ kind: 'opencode', display_name: 'OpenCode', available: true, supported_permission_modes: [], supports_fork: false,
        supports_model_switch: true, models, instances: ['default'] }]}
      canPickModel canPickProvider canReload={false} loading={false} busy={false} accounts={[]}
      onEffortChange={async next => { events.push(`${model}:${next}`); setEffort(next); return true }}
      onModelChange={async (id, next) => { events.push(`${id}:${next}`); setModel(id); setEffort(next!); return true }}
      onProviderChange={async () => true} onReload={() => {}} label={() => null} /></ThemeProvider>
  }
  h.render(<Host />)
  const click = (id: string) => h.fire(h.find(id)!, { eventType: 'click' })
  click('model-picker')
  h.fire(h.find('effort-ultracode')!, { eventType: 'keyDown', key: 'space' })
  expect(events).toEqual(['enhanced:low'])
  expect(h.find('ultra-track')).toBeDefined()
  h.fire(h.find('effort-slider')!, { eventType: 'keyDown', key: 'right' })
  h.fire(h.find('effort-slider')!, { eventType: 'keyDown', key: 'escape' })
  click('model-picker')
  expect(h.find('ultra-track')).toBeDefined()
  click('effort-ultracode')
  expect(events).toEqual(['enhanced:low', 'enhanced:high', 'base:high'])
  expect(h.find('ultra-track')).toBeUndefined()
  h.render(null)
})

test('Codex to Claude stages only Claude effort, discards it on Escape and checks the picked model', async () => {
  const h = harness()
  const common = { available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, instances: ['default'] }
  const picks: Parameters<ModelPickerProps['onProviderChange']>[] = []
  h.render(<ThemeProvider><ModelPicker provider={{ kind: 'codex', instance: 'default' }} model="gpt" effort="xhigh"
    providers={[
      { ...common, kind: 'codex', display_name: 'Codex', models: [{ id: 'gpt', display_name: 'GPT', efforts: ['low', 'xhigh'] }] },
      { ...common, kind: 'claude-code', display_name: 'Claude Code', models: [
        { id: 'opus', display_name: 'Opus', is_default: true, efforts: ['low', 'high', 'max'], default_effort: 'low' },
        { id: 'sonnet', display_name: 'Sonnet', efforts: ['low', 'high'], default_effort: 'high' },
      ] },
    ]}
    canPickModel canPickProvider canReload={false} loading={false} busy={false} accounts={[]}
    onModelChange={async () => { throw Error('changed Codex') }} onEffortChange={async () => { throw Error('changed Codex') }}
    onProviderChange={async (...args) => { picks.push(args); return false }} onReload={() => {}} label={() => null} /></ThemeProvider>)
  const click = (id: string) => h.fire(h.find(id)!, { eventType: 'click' })
  const key = (key: string) => h.fire(h.find('effort-slider')!, { eventType: 'keyDown', key })
  click('model-picker')
  click('model-tab-claude-code:default')
  key('end')
  expect(h.text()).toContain('Max')
  key('escape')
  expect(picks).toEqual([])
  click('model-picker')
  click('model-tab-claude-code:default')
  expect(h.text()).toContain('Low')
  key('end')
  click('model-row-opus')
  click('model-row-sonnet')
  expect(picks.map(([, choice]) => choice?.effort)).toEqual(['max', 'high'])
  // The agent's own default carries a tag instead of a separate "Agent default" row.
  expect(h.find('model-row-default')).toBeUndefined()
  expect(h.find('model-default-tag-opus')).toBeDefined()
  expect(h.find('model-default-tag-sonnet')).toBeUndefined()
  h.render(null)
})

test('a favorite row shows its stored effort and selecting it applies the combination', async () => {
  const h = harness()
  const models: ProviderModel[] = [
    { id: 'p/current', display_name: 'Current', efforts: ['low', 'high'], default_effort: 'low' },
    {
      id: 'p/favorite', display_name: 'Favorite', efforts: ['low', 'high'], default_effort: 'low',
      parameters: [{ id: 'fast', label: 'Fast mode', default: 'off', values: [{ value: 'off', label: 'Standard' }, { value: 'on', label: 'Fast' }] }],
      variants: [
        { id: 'p/favorite', params: { fast: 'off' }, efforts: ['low', 'high'], default_effort: 'low' },
        { id: 'p/favorite:fast', params: { fast: 'on' }, efforts: ['low', 'high'], default_effort: 'low' },
      ],
    },
  ]
  const providers: ProviderStatus[] = [{ kind: 'opencode', display_name: 'OpenCode', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, models, instances: ['default'] }]
  const picks: string[] = []
  const { favorites, recents } = getData()
  patch({ favorites: [{ kind: 'opencode', id: 'p/favorite', effort: 'high', speed: 'on' }] })
  try {
    h.render(
      <ThemeProvider>
        <ModelPicker provider={{ kind: 'opencode', instance: 'default' }} providers={providers} model="p/current" effort="low" canPickModel canPickProvider={false} canReload={false}
          loading={false} busy={false} accounts={[]}
          onModelChange={async (model, effort) => { picks.push(`${model}:${effort ?? ''}`); return true }} onEffortChange={async () => true} onProviderChange={async () => true}
          onReload={() => {}} label={() => null} />
      </ThemeProvider>,
    )
    h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
    h.fire(h.find('model-picker')!, { eventType: 'click' })
    expect(h.text()).toContain('High · Fast')
    h.fire(h.find('model-tab-starred')!, { eventType: 'click' })
    h.fire(h.find('model-row-p/favorite')!, { eventType: 'click' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Stored speed picks the fast variant; stored effort beats the current low.
    expect(picks).toEqual(['p/favorite:fast:high'])
    h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
    h.fire(h.find('model-picker')!, { eventType: 'click' })
    expect(h.find('model-row-p/favorite')).toBeDefined()
    expect(h.find('model-row-p/current')).toBeUndefined()
    h.fire(h.find('model-tab-opencode:default')!, { eventType: 'click' })
    h.fire(h.find('model-row-p/current')!, { eventType: 'click' })
    await Bun.sleep(0)
    h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
    h.fire(h.find('model-picker')!, { eventType: 'click' })
    expect(h.find('model-row-p/current')).toBeDefined()
    // Selecting never rewrites the favorite.
    expect(getData().favorites).toEqual([{ kind: 'opencode', id: 'p/favorite', effort: 'high', speed: 'on' }])
  } finally {
    h.render(null)
    patch({ favorites, recents })
  }
})

test('shift-click toggles a comparison route without closing or picking; the hint counts the runs', () => {
  const h = harness()
  const models = catalog(6)
  const toggled: unknown[] = []
  const picks: string[] = []
  const providers: ProviderStatus[] = [{ kind: 'opencode', display_name: 'OpenCode', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, models, instances: ['default'] }]
  const render = (selected: { provider: { kind: 'opencode'; instance: string }; model: string }[]) => h.render(
    <ThemeProvider>
      <ModelPicker provider={{ kind: 'opencode', instance: 'default' }} providers={providers} model={models[0]!.id} canPickModel canPickProvider={false} canReload={false}
        loading={false} busy={false} accounts={[]} onModelChange={async (model) => { picks.push(model); return true }} onEffortChange={async () => true} onProviderChange={async () => true}
        onReload={() => {}} label={() => null}
        compare={{ selected, onToggle: (selection) => toggled.push(selection), onClear: () => {} }} />
    </ThemeProvider>,
  )
  render([])
  h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  // Idle, comparison is one icon beside the search field: no hint strip, no checkboxes.
  expect(h.find('model-compare-start')).toBeDefined()
  expect(h.find('model-compare-hint')).toBeUndefined()
  h.fire(h.find(`model-row-${models[1]!.id}`)!, { eventType: 'click', modifiers: { shift: true } })
  expect(toggled).toEqual([{ provider: { kind: 'opencode', instance: 'default' }, pinAccount: false, model: models[1]!.id }])
  expect(picks).toEqual([])
  expect(h.find('model-picker-panel')).toBeDefined()
  render([
    { provider: { kind: 'opencode', instance: 'default' }, model: models[0]!.id },
    { provider: { kind: 'opencode', instance: 'default' }, model: models[1]!.id },
  ])
  expect(h.find('model-compare-hint')).toBeDefined()
  expect(h.text()).toContain('2')
  expect(h.find(`model-compare-check-${models[1]!.id}`)).toBeDefined()
  expect(h.find('model-compare-clear')).toBeDefined()
  // In select mode a plain click toggles too, rather than picking and closing.
  h.fire(h.find(`model-row-${models[2]!.id}`)!, { eventType: 'click' })
  expect(toggled).toHaveLength(2)
  expect(picks).toEqual([])
})

test('unknown, fixed, and absent effort tiers each get their own status line', () => {
  const cases: [ProviderModel, string][] = [
    [{ id: 'p/alias', display_name: 'Alias' }, 'No effort tier info from this connection'],
    [{ id: 'p/fixed', display_name: 'Fixed', efforts: ['high'], efforts_reported: true, default_effort: 'high' }, 'Fixed at High'],
    [{ id: 'p/none', display_name: 'None', efforts: [], efforts_reported: true }, 'No effort tiers to choose'],
  ]
  for (const [model, line] of cases) {
    const h = harness()
    open(h, [model])
    expect(h.find('effort-slider')).toBeUndefined()
    expect(h.find('effort-status')).toBeDefined()
    expect(h.text()).toContain(line)
    expect(h.text().toLowerCase()).not.toContain('not supported')
  }
})

test('hides Cursor when Grok Build is listed and lets a user pick an ACP agent with zero cached models', async () => {
  const h = harness()
  const picks: Parameters<ModelPickerProps['onProviderChange']>[] = []
  const accountChanges: (string | null)[] = []
  const providers: ProviderStatus[] = [
    { kind: 'grok-build', display_name: 'Grok Build', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: true, models: [{ id: 'grok-4', display_name: 'Grok 4', is_default: true }], instances: ['default'] },
    { kind: 'cursor', display_name: 'Cursor', available: false, supported_permission_modes: [], supports_fork: false, supports_model_switch: false, models: [], instances: ['default'] },
    { kind: 'acp', display_name: 'ACP agents', available: true, supported_permission_modes: ['supervised'], supports_fork: false, supports_model_switch: false, models: [], instances: ['copilot', 'goose'] },
  ]
  const accounts = [
    { provider: { kind: 'grok-build' as const, instance: 'default' }, name: 'CLI account', status: 'signed_in' as const, is_default: true, projects: [], managed: false, can_sign_out: false },
    { provider: { kind: 'acp' as const, instance: 'copilot' }, name: 'GitHub Copilot', status: 'unknown' as const, is_default: false, projects: [], managed: true, can_sign_out: false },
    { provider: { kind: 'acp' as const, instance: 'goose' }, name: 'Goose', status: 'signed_out' as const, is_default: false, projects: [], managed: true, can_sign_out: false },
  ]
  const acpAgents = [
    { instance: 'copilot', name: 'GitHub Copilot', agent: { source: 'registry' as const, registry_id: 'github-copilot-cli', program: '/bin/copilot', args: [], env: {} }, permission_modes: ['supervised' as const] },
    { instance: 'goose', name: 'Goose', agent: { source: 'registry' as const, registry_id: 'goose', program: '/bin/goose', args: [], env: {} }, permission_modes: ['supervised' as const], problem: { kind: 'signed_out' as const, detail: 'auth', subject: 'acp', title: 'Sign in to Goose' } },
  ]
  h.render(
    <ThemeProvider>
      <ModelPicker
        provider={{ kind: 'grok-build', instance: 'default' }}
        providers={providers}
        accounts={accounts}
        acpAgents={acpAgents}
        model="grok-4"
        canPickModel
        canPickProvider
        canReload={false}
        loading={false}
        busy={false}
        onModelChange={async () => true}
        onEffortChange={async () => true}
        onAccountChange={async (instance) => { accountChanges.push(instance); return true }}
        onProviderChange={async (...args) => { picks.push(args); return true }}
        onReload={() => {}}
        label={() => null}
      />
    </ThemeProvider>,
  )
  h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  // Cursor is filtered out even when the caller passed raw providers.
  expect(h.find('model-tab-cursor:default')).toBeUndefined()
  // Real ACP provider names show instead of "ACP agents".
  expect(h.text()).toContain('GitHub Copilot')
  expect(h.text()).toContain('Goose')
  expect(h.text()).not.toContain('ACP agents')
  // A signed-out ACP agent is dimmed with its short reason in the rail, like mobile.
  expect(h.text()).toContain('Signed out')
  // Browsing an ACP agent with zero models shows a clickable "Use GitHub Copilot" row and commits with pinAccount: true.
  h.fire(h.find('model-tab-acp:copilot')!, { eventType: 'click' })
  expect(h.text()).toContain('Use GitHub Copilot')
  h.fire(h.find('model-row-default')!, { eventType: 'click' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(picks).toEqual([[{ kind: 'acp', instance: 'copilot' }, { pinAccount: true }]])
  expect(accountChanges).toEqual([])
})

test('switching between two ACP agents previews the target instead of calling onAccountChange', async () => {
  const h = harness()
  const picks: Parameters<ModelPickerProps['onProviderChange']>[] = []
  const accountChanges: (string | null)[] = []
  const providers: ProviderStatus[] = [
    { kind: 'acp', display_name: 'ACP agents', available: true, supported_permission_modes: ['supervised'], supports_fork: false, supports_model_switch: false, models: [], instances: ['copilot', 'goose'] },
  ]
  const accounts = [
    { provider: { kind: 'acp' as const, instance: 'copilot' }, name: 'GitHub Copilot', status: 'unknown' as const, is_default: false, projects: [], managed: true, can_sign_out: false },
    { provider: { kind: 'acp' as const, instance: 'goose' }, name: 'Goose', status: 'unknown' as const, is_default: false, projects: [], managed: true, can_sign_out: false },
  ]
  h.render(
    <ThemeProvider>
      <ModelPicker
        provider={{ kind: 'acp', instance: 'copilot' }}
        providers={providers}
        accounts={accounts}
        model="gpt-4.1"
        canPickModel
        canPickProvider
        canReload={false}
        loading={false}
        busy={false}
        onModelChange={async () => true}
        onEffortChange={async () => true}
        onAccountChange={async (instance) => { accountChanges.push(instance); return true }}
        onProviderChange={async (...args) => { picks.push(args); return true }}
        onReload={() => {}}
        label={() => null}
      />
    </ThemeProvider>,
  )
  h.fire(h.find('model-picker')!, { eventType: 'mouseDown' })
  h.fire(h.find('model-picker')!, { eventType: 'click' })
  h.fire(h.find('model-tab-acp:goose')!, { eventType: 'click' })
  expect(accountChanges).toEqual([])
  expect(h.text()).toContain('Use Goose')
  h.fire(h.find('model-row-default')!, { eventType: 'click' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(picks).toEqual([[{ kind: 'acp', instance: 'goose' }, { pinAccount: true }]])
})

test('a blank catalog name titles the picker row with the readable id', () => {
  const h = harness()
  open(h, [{ id: 'claude-opus-5-6', display_name: '   ' }])
  expect(h.text()).toContain('Claude Opus 5.6')
  const labels = [...h.custom.values()].map((props) => props['aria-label'])
  expect(labels).toContain('Pin Claude Opus 5.6 to favorites')
})

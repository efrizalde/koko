// The small clear and trigger buttons inside kit fields follow the same rule as the other kit
// controls: keyboard reachable, and their disabled or open state is spoken, not only shown.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { Combobox } from './Combobox.tsx'
import { SearchField } from './SearchField.tsx'
import { ThemeProvider } from '../ui.tsx'

test('search clear is keyboard reachable and clears on Enter and Space', async () => {
  const { UNIVERSAL_PROPS } = await import('@gpuix/native/host')
  ;(UNIVERSAL_PROPS as Set<string>).add('aria-disabled')
  const cleared: string[] = []
  const h = harness()
  h.render(
    <ThemeProvider><div testId="root">
      <SearchField testId="search" label="Search" value="abc" onChange={(v) => cleared.push(v)} onClear={() => cleared.push('clear')} />
      <SearchField testId="empty-search" label="Empty search" value="" onChange={() => {}} />
    </div></ThemeProvider>,
  )
  const clear = h.find('search-clear')!
  expect(clear).toBeDefined()
  expect(h.props(clear)['aria-label']).toBe('Clear search')
  expect(h.props(clear).tabIndex).toBe(0)
  expect(h.find('empty-search-clear')).toBeUndefined()
  h.fire(clear, { eventType: 'keyDown', key: 'enter' })
  h.fire(clear, { eventType: 'keyDown', key: 'space' })
  expect(cleared).toEqual(['', 'clear', '', 'clear'])
  h.close()
})

test('combobox speaks disabled and open state on its input and trigger', async () => {
  const { UNIVERSAL_PROPS } = await import('@gpuix/native/host')
  ;(UNIVERSAL_PROPS as Set<string>).add('aria-disabled')
  const h = harness()
  h.render(
    <ThemeProvider><div testId="root">
      <Combobox testId="off-combo" items={['main']} label="Base branch" placeholder="Base branch" disabled />
      <Combobox testId="live-combo" items={['main']} label="Branch" placeholder="Branch" />
    </div></ThemeProvider>,
  )
  expect(h.props(h.find('off-combo-input')!)['aria-disabled']).toBe(true)
  const offTrigger = h.props(h.find('off-combo-trigger')!)
  expect(offTrigger['aria-disabled']).toBe(true)
  expect(offTrigger['aria-expanded']).toBe(false)
  expect(offTrigger.tabIndex).toBe(-1)
  const liveTrigger = h.props(h.find('live-combo-trigger')!)
  expect(liveTrigger['aria-disabled'] ?? undefined).toBeUndefined()
  expect(liveTrigger['aria-expanded']).toBe(false)
  expect(h.props(h.find('live-combo-input')!)['aria-disabled'] ?? undefined).toBeUndefined()
  h.close()
})

// Picker chips speak their state in both directions: a menu chip says whether its menu is open, a
// filter chip says whether it is on. A clickable badge names itself like the other kit buttons; a
// plain badge stays a label with no button role or tab stop.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { Badge } from './Badge.tsx'
import { PickerChip } from './PickerChip.tsx'
import { ThemeProvider } from '../ui.tsx'

test('picker chips expose closed and unselected state by mode', async () => {
  // The app registers this at startup when the native build reports extended aria (`native/local-build.ts`).
  const { UNIVERSAL_PROPS } = await import('@gpuix/native/host')
  ;(UNIVERSAL_PROPS as Set<string>).add('aria-pressed')
  const h = harness()
  h.render(
    <ThemeProvider><div testId="root">
      <PickerChip testId="menu-chip" onClick={() => {}}>Model</PickerChip>
      <PickerChip testId="open-chip" open selected onClick={() => {}}>Model</PickerChip>
      <PickerChip testId="filter-off" chevron={false} onClick={() => {}}>All</PickerChip>
      <PickerChip testId="filter-on" chevron={false} selected onClick={() => {}}>Mine</PickerChip>
    </div></ThemeProvider>,
  )
  const menu = h.props(h.find('menu-chip')!)
  expect(menu['aria-expanded']).toBe(false)
  expect(menu['aria-pressed'] ?? undefined).toBeUndefined()
  const open = h.props(h.find('open-chip')!)
  expect(open['aria-expanded']).toBe(true)
  expect(open['aria-pressed']).toBe(true)
  const off = h.props(h.find('filter-off')!)
  expect(off['aria-pressed']).toBe(false)
  expect(off['aria-expanded'] ?? undefined).toBeUndefined()
  expect(h.props(h.find('filter-on')!)['aria-pressed']).toBe(true)
  h.close()
})

test('a clickable badge is a named button and a plain badge is not', () => {
  const pressed: string[] = []
  const h = harness()
  h.render(
    <ThemeProvider><div testId="root">
      <Badge testId="count-badge" label="3 pinned items" onClick={() => pressed.push('count')}>3</Badge>
      <Badge testId="text-badge" onClick={() => pressed.push('text')}>Pinned</Badge>
      <Badge testId="plain-badge">Pinned</Badge>
    </div></ThemeProvider>,
  )
  const count = h.props(h.find('count-badge')!)
  expect(count.role).toBe('button')
  expect(count.tabIndex).toBe(0)
  expect(count['aria-label']).toBe('3 pinned items')
  expect(h.props(h.find('text-badge')!)['aria-label']).toBe('Pinned')
  const plain = h.props(h.find('plain-badge')!)
  expect(plain.role ?? undefined).toBeUndefined()
  expect(plain.tabIndex ?? undefined).toBeUndefined()
  expect(plain['aria-label'] ?? undefined).toBeUndefined()
  h.fire(h.find('count-badge')!, { eventType: 'keyDown', key: 'enter' })
  h.fire(h.find('text-badge')!, { eventType: 'keyDown', key: 'space' })
  expect(pressed).toEqual(['count', 'text'])
  h.close()
})

// The kit toggles speak their state: a mixed checkbox carries its mixed value text, and a disabled or
// invalid toggle says so, matching the other kit controls. The host drops aria props that are not
// registered at startup, so the registration list is part of the state reaching a screen reader.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { Checkbox } from './Checkbox.tsx'
import { Switch } from './Switch.tsx'
import { ThemeProvider } from '../ui.tsx'

test('checkbox and switch expose mixed, disabled and invalid state', async () => {
  // The app registers these at startup when the native build reports extended aria (`native/local-build.ts`).
  const { UNIVERSAL_PROPS } = await import('@gpuix/native/host')
  ;(UNIVERSAL_PROPS as Set<string>).add('aria-checked').add('aria-disabled').add('aria-invalid').add('aria-valuetext')
  const h = harness()
  h.render(
    <ThemeProvider><div testId="root">
      <Checkbox testId="mixed" aria-label="Some" indeterminate disabled invalid />
      <Checkbox testId="plain" aria-label="Plain" checked />
      <Switch testId="off-switch" aria-label="Off switch" disabled />
    </div></ThemeProvider>,
  )
  const mixed = h.props(h.find('mixed')!)
  const dump = (id: number, depth = 0): string => `${' '.repeat(depth)}${id} ${JSON.stringify(h.props(id))}\n` + h.children(id).map((c) => dump(c, depth + 1)).join('')
  console.log('toggle tree\n' + dump(h.find('root')!))
  expect(mixed['aria-checked']).toBeUndefined()
  expect(mixed['aria-valuetext']).toBe('mixed')
  expect(mixed['aria-disabled']).toBe(true)
  expect(mixed['aria-invalid']).toBe(true)
  const plain = h.props(h.find('plain')!)
  expect(plain['aria-checked']).toBe(true)
  expect(plain['aria-disabled']).toBeUndefined()
  expect(plain['aria-invalid']).toBeUndefined()
  const sw = h.props(h.find('off-switch')!)
  expect(sw['aria-checked']).toBe(false)
  expect(sw['aria-disabled']).toBe(true)
  h.close()
})

// The kit fields and removable chips speak their state: a disabled or invalid field and a disabled
// remove button say so, matching the other kit controls. The host drops aria props that are not
// registered at startup, so the registration list is part of the state reaching a screen reader.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { TextField } from './Field.tsx'
import { TextArea } from './TextArea.tsx'
import { TokenChip } from './TokenChip.tsx'
import { ThemeProvider } from '../ui.tsx'

test('fields and token chips expose disabled and invalid state', async () => {
  // The app registers these at startup when the native build reports extended aria (`native/local-build.ts`).
  const { UNIVERSAL_PROPS } = await import('@gpuix/native/host')
  ;(UNIVERSAL_PROPS as Set<string>).add('aria-disabled').add('aria-invalid')
  const h = harness()
  h.render(
    <ThemeProvider><div testId="root">
      <TextField testId="off-field" label="Off field" value="" onChange={() => {}} disabled />
      <TextField testId="plain-field" label="Plain field" value="" onChange={() => {}} />
      <TextArea testId="bad-area" label="Bad area" value="" onChange={() => {}} invalid disabled />
      <TokenChip testId="off-chip" disabled onRemove={() => {}}>Off chip</TokenChip>
      <TokenChip testId="live-chip" onRemove={() => {}}>Live chip</TokenChip>
    </div></ThemeProvider>,
  )
  expect(h.props(h.find('off-field')!)['aria-disabled']).toBe(true)
  const plain = h.props(h.find('plain-field')!)
  expect(plain['aria-disabled'] ?? undefined).toBeUndefined()
  expect(plain['aria-invalid'] ?? undefined).toBeUndefined()
  const area = h.props(h.find('bad-area')!)
  expect(area['aria-invalid']).toBe(true)
  expect(area['aria-disabled']).toBe(true)
  expect(h.props(h.find('off-chip-remove')!)['aria-disabled']).toBe(true)
  expect(h.props(h.find('live-chip-remove')!)['aria-disabled'] ?? undefined).toBeUndefined()
  h.close()
})

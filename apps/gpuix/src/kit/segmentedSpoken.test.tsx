// A segmented option speaks its count and its unavailable reason with its label: the count
// trails the label on screen and the reason only shows in a tooltip, so hearing the label
// alone hides both. A plain option still speaks its label only, and a blank reason adds
// nothing.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { Segmented } from './Segmented.tsx'
import { ThemeProvider } from '../ui.tsx'

test('segmented options speak count and unavailable reason with the label', async () => {
  const { UNIVERSAL_PROPS } = await import('@gpuix/native/host')
  ;(UNIVERSAL_PROPS as Set<string>).add('aria-checked').add('aria-disabled')
  const h = harness()
  h.render(
    <ThemeProvider>
      <Segmented testId="state" aria-label="State" value="open" onChange={() => {}} options={[
        { value: 'open', label: 'Open', count: 12 },
        { value: 'turn', label: 'Turn', unavailable: 'No turns yet' },
        { value: 'all', label: 'All', count: 0 },
        { value: 'plain', label: 'Plain' },
        { value: 'blank', label: 'Blank', unavailable: '   ' },
      ]} />
    </ThemeProvider>,
  )
  expect(h.props(h.find('state-open')!)['aria-label']).toBe('Open, 12')
  expect(h.props(h.find('state-open')!)['aria-checked']).toBe(true)
  expect(h.props(h.find('state-turn')!)['aria-label']).toBe('Turn. No turns yet')
  expect(h.props(h.find('state-turn')!)['aria-disabled']).toBe(true)
  expect(h.props(h.find('state-all')!)['aria-label']).toBe('All, 0')
  expect(h.props(h.find('state-plain')!)['aria-label']).toBe('Plain')
  expect(h.props(h.find('state-blank')!)['aria-label']).toBe('Blank')
  h.close()
})

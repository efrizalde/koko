// A radio row speaks its description with its title: the description is the part that tells
// same titled rows apart (a folder path, a verdict hint), so hearing the title alone is not
// enough to choose. A row with no description, or a blank one, speaks its title only.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { RadioRow } from './RadioRow.tsx'
import { ThemeProvider } from '../ui.tsx'

test('radio rows speak title and description together', async () => {
  const { UNIVERSAL_PROPS } = await import('@gpuix/native/host')
  ;(UNIVERSAL_PROPS as Set<string>).add('aria-checked')
  const h = harness()
  h.render(
    <ThemeProvider><div testId="root" role="radiogroup" aria-label="Main folder">
      <RadioRow testId="with-description" checked title="koko" description="~/work/koko" onSelect={() => {}} />
      <RadioRow testId="title-only" checked={false} title="Approve" onSelect={() => {}} />
      <RadioRow testId="blank-description" checked={false} title="Comment" description="   " onSelect={() => {}} />
    </div></ThemeProvider>,
  )
  expect(h.props(h.find('with-description')!)['aria-label']).toBe('koko. ~/work/koko')
  expect(h.props(h.find('with-description')!)['aria-checked']).toBe(true)
  expect(h.props(h.find('title-only')!)['aria-label']).toBe('Approve')
  expect(h.props(h.find('blank-description')!)['aria-label']).toBe('Comment')
  h.close()
})

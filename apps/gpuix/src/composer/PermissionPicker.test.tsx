// Managed requirements can forbid a mode (issue #1043): the picker hides it
// instead of showing a dead row, and a thread set to it shows the clamped
// mode that will actually run.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { ThemeProvider } from '../ui.tsx'
import { PermissionPicker } from './PermissionPicker.tsx'
import type { ProviderStatus } from '../../../../packages/koko-client/src/types.ts'

const status = {
  kind: 'codex',
  display_name: 'Codex',
  available: true,
  supported_permission_modes: ['supervised', 'accept-edits', 'auto'],
  supports_fork: false,
  supports_model_switch: true,
  models: [],
  instances: ['default'],
} as ProviderStatus

test('a forbidden mode is hidden and the chip shows the clamped mode', () => {
  const h = harness()
  try {
    h.render(
      <ThemeProvider>
        <PermissionPicker mode="full-access" kind="codex" status={status} onChange={() => {}} />
      </ThemeProvider>,
    )
    expect(h.text()).toContain('Approve for me')
    expect(h.text()).not.toContain('Full access')
    expect(h.text()).not.toContain('Choose permissions')
    h.fire(h.find('mode-picker')!, { eventType: 'click' })
    expect(h.find('mode-auto')).toBeTruthy()
    expect(h.find('mode-full-access')).toBeFalsy()
    expect(h.text()).not.toContain('Unrestricted access')
  } finally {
    h.close()
  }
})

test('every reported mode is offered when nothing is forbidden', () => {
  const h = harness()
  try {
    h.render(
      <ThemeProvider>
        <PermissionPicker
          mode="supervised"
          kind="codex"
          status={{ ...status, supported_permission_modes: ['supervised', 'accept-edits', 'auto', 'full-access'] }}
          onChange={() => {}}
        />
      </ThemeProvider>,
    )
    h.fire(h.find('mode-picker')!, { eventType: 'click' })
    expect(h.find('mode-full-access')).toBeTruthy()
    expect(h.text()).toContain('Full access')
  } finally {
    h.close()
  }
})

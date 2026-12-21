// While the daemon moves an earlier Cursor SDK to this release's, the tile says Cursor is installing, not missing.
import { expect, test } from 'bun:test'
import type { CursorSetupStatus, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'

const { agentFor } = await import('./agentsStore.ts')
const provider = (over: Partial<ProviderStatus> = {}): ProviderStatus => ({ kind: 'cursor', display_name: 'Cursor', available: false, supported_permission_modes: [], supports_fork: false, supports_model_switch: false, instances: [], unavailable_reason: 'Updating Cursor’s SDK from 1.2.0 to 1.4.2. Cursor will be ready in a minute.', ...over })
const sdk = (over: Partial<CursorSetupStatus> = {}): CursorSetupStatus => ({ sdk_version: '1.4.2', installed: false, previous_version: '1.2.0', account: 'unknown', installing: false, signing_in: false, ...over })

test('an automatic SDK update reads as installing, and a failed one as an update to run', () => {
  expect(agentFor('cursor', [provider()], [], sdk({ installing: true }), true)).toMatchObject({ state: 'installing', reason: expect.stringContaining('Updating') })
  expect(agentFor('cursor', [provider()], [], sdk({ error: 'npm ERR! network request failed' }), true).state).toBe('update')
  expect(agentFor('cursor', [provider()], [], sdk({ problem: 'Install Node.js' }), true).state).toBe('update')
  // No earlier SDK and nothing wrong: Cursor is simply not installed.
  expect(agentFor('cursor', [provider()], [], sdk({ previous_version: null }), true).state).toBe('missing')
})

test('a running sign-in carries its progress words, and clears them when it ends', () => {
  const waiting = sdk({ installed: true, account: 'signed_out', signing_in: true, progress_message: 'Waiting for the Cursor sign-in to finish…' })
  expect(agentFor('cursor', [provider({ available: true })], [], waiting, true)).toMatchObject({ state: 'waiting', progress: 'Waiting for the Cursor sign-in to finish…' })
  // No message from the daemon: the popover falls back to its generic line.
  expect(agentFor('cursor', [provider({ available: true })], [], sdk({ installed: true, account: 'signed_out', signing_in: true }), true).progress).toBeNull()
  // Ended: a stale message never lingers on the tile.
  expect(agentFor('cursor', [provider({ available: true })], [], sdk({ installed: true, account: 'signed_in', signing_in: false, progress_message: 'Waiting…' }), true).progress).toBeNull()
})

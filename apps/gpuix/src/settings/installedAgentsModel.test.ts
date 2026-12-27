// Installed agents: each line says only what Koko has read, and the update button appears only where an updater can run.
import { describe, expect, test } from 'bun:test'
import type { CursorSetupStatus, HarnessUpdate, ProviderKind, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { canCheckForUpdates, canUpdateNow, checkedPhrase, cursorSdkLine, discoveryNote, failureDetail, installedAgentsOwnedKinds, installedAgentsSpoken, updateLine } from './installedAgentsModel.ts'

const now = Date.parse('2026-11-02T12:00:00Z')
const record = (status: HarnessUpdate['status'], message = '', checked_at: string | null = '2026-11-02T09:00:00Z'): HarnessUpdate =>
  ({ kind: 'antigravity', status, message, version: '1.4.12', checked_at })
const provider = (patch: Partial<ProviderStatus> = {}) => ({ kind: 'antigravity', available: true, ...patch }) as ProviderStatus
const sdk = (patch: Partial<CursorSetupStatus> = {}): CursorSetupStatus =>
  ({ sdk_version: '1.2.0', installed: false, account: 'unknown', installing: false, signing_in: false, ...patch })

describe('update line', () => {
  test('up to date says when it was checked', () => {
    expect(updateLine(record('current'), now)).toEqual({ text: 'Up to date · checked 3h ago', tone: 'normal' })
    expect(checkedPhrase('2026-11-02T11:59:50Z', now)).toBe('checked just now')
    expect(checkedPhrase(null, now)).toBe('')
  })
  test('never checked says nothing rather than guessing', () => {
    expect(updateLine(record('not_checked', 'Not checked yet', null), now)).toBeNull()
    expect(updateLine(undefined, now)).toBeNull()
  })
  test('progress and reasons pass through; a failure is a warning', () => {
    expect(updateLine(record('waiting', 'Waiting for active turns and background work to finish'), now)?.text).toBe('Waiting for active turns and background work to finish')
    // The headline says what to do; the updater's own text is behind Show details.
    expect(updateLine(record('failed', 'agy update exited with 1'), now)).toEqual({ text: 'The last update didn’t finish. Try again, or run the updater in your terminal.', tone: 'warning' })
    expect(failureDetail(record('failed', 'agy update exited with 1'))).toBe('agy update exited with 1')
    expect(failureDetail(record('current'))).toBeNull()
    expect(updateLine(record('updated'), now)?.text).toBe('Updated · checked 3h ago. New turns use this version.')
  })
})

describe('a newer version', () => {
  const newer = (patch: Partial<HarnessUpdate> = {}): HarnessUpdate => ({ ...record('current'), update_available: true, latest_version: '1.5.0', ...patch })
  test('says it is out and offers Update now', () => {
    expect(updateLine(newer(), now)).toEqual({ text: '1.5.0 is out', tone: 'normal' })
    expect(canUpdateNow(provider(), newer(), false)).toBe(true)
    expect(canUpdateNow(provider({ kind: 'cursor' }), newer({ kind: 'cursor' }), false), 'the Cursor CLI updates too').toBe(true)
  })
  test('not for a custom binary, a missing agent, or nothing newer', () => {
    expect(canUpdateNow(provider(), newer(), true)).toBe(false)
    expect(canUpdateNow(provider({ available: false }), newer(), false)).toBe(false)
    expect(canUpdateNow(provider(), record('current'), false)).toBe(false)
  })
  test('while it updates, the progress shows instead', () => {
    expect(updateLine(newer({ status: 'updating', message: 'Checking and installing updates…' }), now)?.text).toBe('Checking and installing updates…')
  })
})

describe('check for updates', () => {
  test('only for an installed agent Koko can update', () => {
    expect(canCheckForUpdates(provider(), record('current'), false)).toBe(true)
    expect(canCheckForUpdates(provider({ available: false }), record('current'), false)).toBe(false)
    expect(canCheckForUpdates(provider(), record('current'), true)).toBe(false)
    expect(canCheckForUpdates(provider(), record('unsupported', 'Managed or pinned installation.'), false)).toBe(false)
    expect(canCheckForUpdates(provider({ kind: 'cursor' }), undefined, false)).toBe(false)
  })
})

describe('Cursor SDK line', () => {
  test('an earlier release’s SDK reads as an update, not a missing install', () => {
    expect(cursorSdkLine({ status: sdk({ previous_version: '1.0.35' }), error: '' })).toBe('SDK 1.0.35 is installed. This version of Koko needs 1.2.0.')
  })
  test('missing, installing, a machine problem and a failed install each say so', () => {
    expect(cursorSdkLine({ status: sdk(), error: '' })).toBe('Needs Cursor’s SDK, which installs separately from the Cursor app.')
    expect(cursorSdkLine({ status: sdk({ installing: true, previous_version: '1.0.35' }), error: '' })).toBe('Installing SDK 1.2.0…')
    expect(cursorSdkLine({ status: sdk({ problem: 'Install Node.js, then try again.' }), error: '' })).toBe('Install Node.js, then try again.')
    expect(cursorSdkLine({ status: sdk(), error: 'npm ci failed' })).toBe('npm ci failed')
  })
  test('nothing to add once the SDK is installed', () => {
    expect(cursorSdkLine({ status: sdk({ installed: true }), error: '' })).toBeNull()
    expect(cursorSdkLine({ status: null, error: '' })).toBeNull()
  })
})

describe('discovery note', () => {
  const left = 'Models from this project were left out: Pi asked "Approve project server?" while starting, and only a thread can answer. Start a thread to approve and use them.'
  test('a working agent shows what Koko could not read', () => {
    expect(discoveryNote(provider({ unavailable_reason: left }))).toBe(left)
    const listing = "Pi's models could not be listed. Start a thread to use its configured model, or refresh models."
    expect(discoveryNote(provider({ unavailable_reason: listing }))).toBe(listing)
  })
  test('an agent that cannot run says why in its first line instead', () => {
    expect(discoveryNote(provider({ available: false, unavailable_reason: 'Pi is older than the required 1.6.0.' }))).toBeNull()
  })
  test('nothing to say, nothing shown; technical text never is', () => {
    expect(discoveryNote(provider())).toBeNull()
    expect(discoveryNote(provider({ unavailable_reason: 'Model discovery failed: spawn /home/me/bin/pi ENOENT' }))).toBeNull()
  })
})

describe('installed agents spoken results', () => {
  const agent = (kind: string, name: string, patch: Partial<ProviderStatus> = {}) =>
    ({ kind, display_name: name, available: true, ...patch }) as ProviderStatus
  const agents = [agent('claude', 'Claude'), agent('codex', 'Codex'), agent('pi', 'Pi', { available: false })]
  const base = { providers: agents, records: [], disabled: undefined, starting: [], failure: null, auto_update_harnesses: false }

  test('empty speaks the visible row, settled speaks honest counts', () => {
    expect(installedAgentsSpoken({ ...base, providers: [] })).toBe(
      'No agent information available. Check the connection to this machine.',
    )
    expect(installedAgentsSpoken(base)).toBe('Installed agents ready. 2 available, 1 not available.')
    expect(installedAgentsSpoken({ ...base, disabled: ['codex'] })).toBe(
      'Installed agents ready. 1 available, 1 not available, 1 disabled.',
    )
  })

  test('checking, waiting, updating, out, failed, and updated speak by name', () => {
    expect(installedAgentsSpoken({ ...base, starting: ['claude'] })).toContain('Checking Claude for updates.')
    const rec = (kind: string, status: HarnessUpdate['status'], patch: Partial<HarnessUpdate> = {}): HarnessUpdate =>
      ({ kind: kind as HarnessUpdate['kind'], status, message: 'progress text', version: '1.0.0', checked_at: null, ...patch })
    expect(installedAgentsSpoken({ ...base, records: [rec('claude', 'waiting')] })).toContain('Claude update is waiting.')
    expect(installedAgentsSpoken({ ...base, records: [rec('claude', 'updating'), rec('codex', 'updating')] }))
      .toContain('Updating Claude and Codex.')
    expect(installedAgentsSpoken({ ...base, records: [rec('claude', 'current', { update_available: true, latest_version: '2.0.0' })] }))
      .toContain('Claude 2.0.0 is out.')
    expect(installedAgentsSpoken({ ...base, records: [rec('claude', 'failed')] }))
      .toContain("The last Claude update didn't finish.")
    expect(installedAgentsSpoken({ ...base, records: [rec('claude', 'updated')] }))
      .toContain('Claude updated. New turns use the new version.')
  })

  test('automatic updates keep the finished toast as the single spoken source', () => {
    const rec = (status: HarnessUpdate['status']): HarnessUpdate =>
      ({ kind: 'claude' as ProviderKind, status, message: '', version: '1.0.0', checked_at: null })
    expect(installedAgentsSpoken({ ...base, records: [rec('updated')] }))
      .toContain('Claude updated. New turns use the new version.')
    expect(installedAgentsSpoken({ ...base, auto_update_harnesses: true, records: [rec('updated')] }))
      .toBe('Installed agents ready. 2 available, 1 not available.')
    expect(installedAgentsSpoken({ ...base, auto_update_harnesses: true, records: [rec('waiting')] }))
      .toContain('Claude update is waiting.')
    expect(installedAgentsSpoken({ ...base, auto_update_harnesses: true, records: [rec('updating')] }))
      .toContain('Updating Claude.')
  })

  test('a thrown check speaks its row text, progress and checked times never re-announce', () => {
    expect(installedAgentsSpoken({ ...base, failure: { kind: 'claude', text: 'Could not check Claude for updates.' } }))
      .toContain('Could not check Claude for updates.')
    const busy = (message: string, checked_at: string): HarnessUpdate =>
      ({ kind: 'claude' as ProviderKind, status: 'updating', message, version: '1.0.0', checked_at })
    expect(installedAgentsSpoken({ ...base, records: [busy('halfway', '2026-11-02T09:00:00Z')] }))
      .toBe(installedAgentsSpoken({ ...base, records: [busy('nearly done', '2026-11-02T10:00:00Z')] }))
  })

  test('a disabled or unavailable agent names no update event, matching its row', () => {
    const rec: HarnessUpdate = { kind: 'codex' as ProviderKind, status: 'failed', message: 'x', version: '1.0.0', checked_at: null }
    expect(installedAgentsSpoken({ ...base, disabled: ['codex'], records: [rec] })).not.toContain("didn't finish")
  })

  test('owned kinds mirror the clauses the summary actually speaks', () => {
    const rec = (kind: string, status: HarnessUpdate['status'], patch: Partial<HarnessUpdate> = {}): HarnessUpdate =>
      ({ kind: kind as HarnessUpdate['kind'], status, message: '', version: '1.0.0', checked_at: null, ...patch })
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'updated'), rec('codex', 'failed')] })).toEqual(['claude', 'codex'] as ProviderKind[])
    // A newer version still out replaces the updated and failed clauses.
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'updated', { update_available: true, latest_version: '2.0.0' })] })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'failed', { update_available: true, latest_version: '2.0.0' })] })).toEqual([])
    // A local check failure and a checking state replace them too.
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'updated')], failure: { kind: 'claude', text: 'Could not check Claude for updates.' } })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'failed')], starting: ['claude'] })).toEqual([])
    // Disabled, unavailable, busy, and automatic updates own nothing here.
    expect(installedAgentsOwnedKinds({ ...base, disabled: ['claude'], records: [rec('claude', 'updated')] })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('pi', 'updated')] })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'updating')] })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, auto_update_harnesses: true, records: [rec('claude', 'updated')] })).toEqual([])
  })
})

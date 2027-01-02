// Installed agents: each line says only what Koko has read, and the update button appears only where an updater can run.
import { describe, expect, test } from 'bun:test'
import type { HarnessUpdate, ProviderKind, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { canRunUpdater, canUpdateNow, checkedPhrase, discoveryNote, failureDetail, installedAgentsOwnedKinds, installedAgentsSpoken, isMissing, lastChecked, updateLine } from './installedAgentsModel.ts'

const now = Date.parse('2026-11-02T12:00:00Z')
const record = (status: HarnessUpdate['status'], patch: Partial<HarnessUpdate> = {}): HarnessUpdate =>
  ({ kind: 'antigravity', status, message: '', version: '1.4.12', checked_at: '2026-11-02T09:00:00Z', ...patch })
const newer = (status: HarnessUpdate['status'], patch: Partial<HarnessUpdate> = {}) => record(status, { update_available: true, latest_version: '1.5.0', ...patch })
const provider = (patch: Partial<ProviderStatus> = {}) => ({ kind: 'antigravity', available: true, ...patch }) as ProviderStatus

describe('update line', () => {
  test('a version check that found nothing newer says up to date, even before any update ran', () => {
    expect(updateLine(record('current'), now)).toEqual({ text: 'Up to date', tone: 'normal' })
    expect(updateLine(record('not_checked', { latest_version: '1.4.12' }), now)?.text).toBe('Up to date')
    expect(updateLine(record('updated'), now)?.text).toBe('Updated. New turns use this version.')
  })
  test('never checked says nothing rather than guessing', () => {
    expect(updateLine(record('not_checked', { message: 'Not checked yet' }), now)).toBeNull()
    expect(updateLine(undefined, now)).toBeNull()
  })
  test('waiting says what for; updating says the step, how far and how long', () => {
    expect(updateLine(newer('waiting', { message: 'Updates when 2 running chats finish' }), now)?.text).toBe('Updates when 2 running chats finish')
    const updating = { message: 'Downloading', started_at: '2026-11-02T11:58:40Z' }
    expect(updateLine(newer('updating', updating), now)?.text).toBe('Downloading · 1m 20s')
    expect(updateLine(newer('updating', { ...updating, progress_percent: 42 }), now)?.text).toBe('Downloading · 42% · 1m 20s')
    // A daemon that sends no progress still shows its own words.
    expect(updateLine(newer('updating', { message: 'Checking and installing updates…' }), now)?.text).toBe('Checking and installing updates…')
  })
  test('a failure is a warning, with its version still on offer and its reason in the details', () => {
    const failed = newer('failed', { message: 'agy update exited with 1' })
    expect(updateLine(failed, now)).toEqual({ text: 'The update to 1.5.0 didn’t finish', tone: 'warning' })
    expect(failureDetail(failed)).toBe('agy update exited with 1')
    expect(updateLine(record('failed'), now)?.text).toBe('The last update didn’t finish')
    expect(failureDetail(record('current', { message: 'Up to date' }))).toBeNull()
  })
  test('an update Koko cannot install says why beside the version', () => {
    expect(updateLine(newer('unsupported', { message: 'Managed or pinned installation.' }), now)?.text).toBe('1.5.0 is out. Managed or pinned installation.')
  })
})

describe('when versions were checked', () => {
  test('the page is as old as its oldest answer; an install with no feed does not count', () => {
    const at = (latest_checked_at: string, latest_version?: string) => record('current', { latest_checked_at, latest_version })
    expect(lastChecked([at('2026-11-02T11:00:00Z', '1.5.0'), at('2026-11-02T09:00:00Z', '1.5.0'), at('2026-11-01T09:00:00Z')])).toBe('2026-11-02T09:00:00Z')
    expect(lastChecked([at('not a date', '1.5.0'), at('2026-11-02T09:00:00Z', '1.5.0')])).toBe('2026-11-02T09:00:00Z')
    expect(lastChecked([record('current')])).toBeNull()
    expect(checkedPhrase('2026-11-02T09:00:00Z', now)).toBe('Checked 3h ago')
    expect(checkedPhrase('2026-11-02T11:59:50Z', now)).toBe('Checked just now')
    expect(checkedPhrase(null, now)).toBe('')
  })
})

describe('what a row offers', () => {
  test('an update where a newer version is out, for one too old to run as well', () => {
    expect(updateLine(newer('current'), now)).toEqual({ text: '1.5.0 is out', tone: 'normal' })
    expect(canUpdateNow(provider(), newer('current'), false)).toBe(true)
    expect(canUpdateNow(provider({ available: false, binary_path: '/usr/bin/agy' }), newer('current'), false)).toBe(true)
  })
  test('not for a custom binary, a missing agent, or nothing newer', () => {
    expect(canUpdateNow(provider(), newer('current'), true)).toBe(false)
    expect(canUpdateNow(provider({ available: false }), newer('current'), false)).toBe(false)
    expect(canUpdateNow(provider(), record('current'), false)).toBe(false)
  })
  test('its own updater only where Koko knows no release feed', () => {
    expect(canRunUpdater(provider(), record('current'), false)).toBe(true)
    expect(canRunUpdater(provider(), record('current', { latest_version: '1.4.12' }), false)).toBe(false)
    expect(canRunUpdater(provider(), record('waiting'), false)).toBe(false)
    expect(canRunUpdater(provider(), record('unsupported'), false)).toBe(false)
    expect(canRunUpdater(provider(), record('current'), true)).toBe(false)
  })
  test('only an agent with no program here is not installed; one turned off keeps its switch', () => {
    expect(isMissing(provider({ available: false }), [])).toBe(true)
    expect(isMissing(provider({ available: false, binary_path: '/usr/bin/agy' }), [])).toBe(false)
    expect(isMissing(provider({ available: false }), ['antigravity'])).toBe(false)
    expect(isMissing(provider(), undefined)).toBe(false)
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
  const base = { providers: agents, records: [], disabled: undefined, starting: [], checking: false, auto_update_harnesses: false }

  test('empty speaks the visible row, settled speaks honest counts', () => {
    expect(installedAgentsSpoken({ ...base, providers: [] })).toBe(
      'No agent information available. Check the connection to this machine.',
    )
    expect(installedAgentsSpoken(base)).toBe('Installed agents ready. 2 available, 1 not available.')
    expect(installedAgentsSpoken({ ...base, disabled: ['codex'] })).toBe(
      'Installed agents ready. 1 available, 1 not available, 1 disabled.',
    )
  })

  test('checking, starting, waiting, updating, out, failed, and updated speak by name', () => {
    expect(installedAgentsSpoken({ ...base, checking: true })).toContain('Checking for updates.')
    expect(installedAgentsSpoken({ ...base, starting: ['claude'] })).toContain('Getting ready to update Claude.')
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

  test('progress never re-announces', () => {
    const busy = (message: string, progress_percent: number): HarnessUpdate =>
      ({ kind: 'claude' as ProviderKind, status: 'updating', message, version: '1.0.0', checked_at: null, progress_percent })
    expect(installedAgentsSpoken({ ...base, records: [busy('Downloading', 10)] }))
      .toBe(installedAgentsSpoken({ ...base, records: [busy('Installing', 90)] }))
  })

  test('a disabled or unavailable agent names no update event, matching its row', () => {
    const rec: HarnessUpdate = { kind: 'codex' as ProviderKind, status: 'failed', message: 'x', version: '1.0.0', checked_at: null }
    expect(installedAgentsSpoken({ ...base, disabled: ['codex'], records: [rec] })).not.toContain("didn't finish")
  })

  test('owned kinds mirror the clauses the summary actually speaks', () => {
    const rec = (kind: string, status: HarnessUpdate['status'], patch: Partial<HarnessUpdate> = {}): HarnessUpdate =>
      ({ kind: kind as HarnessUpdate['kind'], status, message: '', version: '1.0.0', checked_at: null, ...patch })
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'updated'), rec('codex', 'failed')] })).toEqual(['claude', 'codex'] as ProviderKind[])
    // A newer version still out replaces the updated clause; a failed one says so whatever is on offer.
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'updated', { update_available: true, latest_version: '2.0.0' })] })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'failed', { update_available: true, latest_version: '2.0.0' })] })).toEqual(['claude'] as string[] as ProviderKind[])
    // An update just asked for replaces them too.
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'failed')], starting: ['claude'] })).toEqual([])
    // Disabled, unavailable, busy, and automatic updates own nothing here.
    expect(installedAgentsOwnedKinds({ ...base, disabled: ['claude'], records: [rec('claude', 'updated')] })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('pi', 'updated')] })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, records: [rec('claude', 'updating')] })).toEqual([])
    expect(installedAgentsOwnedKinds({ ...base, auto_update_harnesses: true, records: [rec('claude', 'updated')] })).toEqual([])
  })
})

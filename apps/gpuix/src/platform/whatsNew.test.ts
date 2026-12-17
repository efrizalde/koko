import { afterEach, describe, expect, test } from 'bun:test'
import { decideWhatsNew, dismissWhatsNew, maybeShowWhatsNew, recordFirstInstall, resetWhatsNewSession, SEEN_KEY, type WhatsNewDeps } from './whatsNew.ts'
import type { ReleaseEntry } from './releaseHistory.ts'

const entry = (version: string): ReleaseEntry => ({ version, channel: 'Stable', date: null, summary: `Notes for ${version}`, links: [] })
const HISTORY = [entry('0.3.0'), entry('0.2.0'), entry('0.1.0')]

function fakeDeps(options: { version?: string; prefs?: Record<string, unknown>; readFails?: boolean; writeFails?: boolean } = {}) {
  const prefs: Record<string, unknown> = { ...(options.prefs ?? {}) }
  const deps: WhatsNewDeps = {
    read: () => {
      if (options.readFails) throw Error('unreadable')
      return { ...prefs }
    },
    write: (key, value) => {
      if (options.writeFails) throw Error('unwritable')
      prefs[key] = value
    },
    version: () => options.version ?? '0.2.0',
    history: HISTORY,
  }
  return { deps, prefs }
}

afterEach(() => resetWhatsNewSession())

describe('startup before the delayed release dialog', () => {
  test('a device ID created during startup does not turn a fresh install into an upgrade', () => {
    const { deps, prefs } = fakeDeps()
    recordFirstInstall(deps)
    deps.write('deviceId', 'desktop-test')
    expect(decideWhatsNew(deps)).toEqual({ show: null, record: null })
    expect(prefs).toEqual({ [SEEN_KEY]: '0.2.0', deviceId: 'desktop-test' })
  })

  test('existing profiles still claim their upgrade only when the dialog opens', () => {
    for (const prefs of [{ deviceId: 'existing' }, { [SEEN_KEY]: '0.1.0' }]) {
      const { deps } = fakeDeps({ prefs })
      recordFirstInstall(deps)
      expect(deps.read()).toEqual(prefs)
      expect(decideWhatsNew(deps).show?.version).toBe('0.2.0')
    }
  })
})

describe('decideWhatsNew', () => {
  test('first install records the version and shows nothing', () => {
    const { deps } = fakeDeps({ prefs: {} })
    expect(decideWhatsNew(deps)).toEqual({ show: null, record: '0.2.0' })
  })

  test('an install predating the feature counts as an upgrade', () => {
    const { deps } = fakeDeps({ prefs: { 'koko.update.dismissed-version': '0.1.0' } })
    const decision = decideWhatsNew(deps)
    expect(decision.show?.version).toBe('0.2.0')
  })

  test('upgrade shows the new version notes once', () => {
    const { deps } = fakeDeps({ prefs: { [SEEN_KEY]: '0.1.0' } })
    expect(decideWhatsNew(deps)).toEqual({ show: entry('0.2.0'), claim: '0.2.0' })
  })

  test('same version stays quiet', () => {
    const { deps } = fakeDeps({ prefs: { [SEEN_KEY]: '0.2.0' } })
    expect(decideWhatsNew(deps)).toEqual({ show: null, record: null })
  })

  test('downgrade stays quiet and never lowers the marker', () => {
    const { deps } = fakeDeps({ version: '0.1.0', prefs: { [SEEN_KEY]: '0.2.0' } })
    expect(decideWhatsNew(deps)).toEqual({ show: null, record: null })
  })

  test('dev build shows the last stable notes, claimed against the dev version', () => {
    const { deps } = fakeDeps({ version: '0.3.0-dev.2', prefs: { [SEEN_KEY]: '0.1.0' } })
    expect(decideWhatsNew(deps)).toEqual({ show: entry('0.2.0'), claim: '0.3.0-dev.2' })
  })

  test('a later dev build does not repeat notes already shown', () => {
    const { deps } = fakeDeps({ version: '0.3.0-dev.5', prefs: { [SEEN_KEY]: '0.3.0-dev.2' } })
    expect(decideWhatsNew(deps)).toEqual({ show: null, record: '0.3.0-dev.5' })
  })

  test('the stable release after a dev build still gets its dialog', () => {
    const { deps } = fakeDeps({ version: '0.3.0', prefs: { [SEEN_KEY]: '0.3.0-dev.5' } })
    expect(decideWhatsNew(deps)).toEqual({ show: entry('0.3.0'), claim: '0.3.0' })
  })

  test('no bundled notes for the version records silently', () => {
    const { deps } = fakeDeps({ version: '0.0.1', prefs: { 'koko.starPrompt.dismissed': true } })
    expect(decideWhatsNew(deps)).toEqual({ show: null, record: '0.0.1' })
  })

  test('unreadable prefs never show the dialog', () => {
    const { deps } = fakeDeps({ readFails: true })
    expect(decideWhatsNew(deps)).toEqual({ show: null, record: null })
  })

  test('an unparseable running version never shows the dialog', () => {
    const { deps } = fakeDeps({ version: 'dev', prefs: { [SEEN_KEY]: '0.1.0' } })
    expect(decideWhatsNew(deps)).toEqual({ show: null, record: null })
  })
})

describe('maybeShowWhatsNew', () => {
  test('claims on open; dismissal is permanent for that version', () => {
    const { deps, prefs } = fakeDeps({ prefs: { [SEEN_KEY]: '0.1.0' } })
    maybeShowWhatsNew(deps)
    expect(prefs[SEEN_KEY]).toBe('0.2.0')
    dismissWhatsNew()
    // Next launch: a fresh session over the same prefs shows nothing.
    resetWhatsNewSession()
    maybeShowWhatsNew(deps)
    expect(decideWhatsNew(deps).show).toBeNull()
  })

  test('runs once per session', () => {
    const { deps, prefs } = fakeDeps({ prefs: { [SEEN_KEY]: '0.1.0' } })
    maybeShowWhatsNew(deps)
    dismissWhatsNew()
    maybeShowWhatsNew(deps)
    expect(prefs[SEEN_KEY]).toBe('0.2.0')
  })

  test('first install records without showing', () => {
    const { deps, prefs } = fakeDeps({ prefs: {} })
    maybeShowWhatsNew(deps)
    expect(prefs[SEEN_KEY]).toBe('0.2.0')
  })

  test('unwritable prefs suppress the dialog', () => {
    const { deps, prefs } = fakeDeps({ prefs: { [SEEN_KEY]: '0.1.0' }, writeFails: true })
    maybeShowWhatsNew(deps)
    expect(prefs[SEEN_KEY]).toBe('0.1.0')
    expect(decideWhatsNew({ ...deps, write: () => {} }).show?.version).toBe('0.2.0')
  })
})

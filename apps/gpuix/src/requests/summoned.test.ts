import { describe, expect, test } from 'bun:test'
import { isStale } from './progress.ts'
import { codeRuns } from './summoned.tsx'
import { loginView } from './Login.tsx'
import { permissionShowsFinder, permissionView, permissionWaitHint } from './Permission.tsx'

describe('summoned cards', () => {
  test('splits backticked runs as code', () => {
    expect(codeRuns('`gh` for this Mac')).toEqual([{ text: 'gh', code: true }, { text: ' for this Mac', code: false }])
    expect(codeRuns('no code')).toEqual([{ text: 'no code', code: false }])
  })

  test('maps the sign-in phases to the card body', () => {
    expect(loginView(undefined)).toBe('ask')
    expect(loginView('asking')).toBe('ask')
    expect(loginView('failed')).toBe('ask')
    expect(loginView('waiting')).toBe('wait')
    expect(loginView('verifying')).toBe('wait')
    expect(loginView('paste_code')).toBe('paste')
    expect(loginView('done')).toBe('done')
  })

  test('maps the permission phases to the card body', () => {
    expect(permissionView(undefined)).toBe('ask')
    expect(permissionView('waiting')).toBe('wait')
    expect(permissionView('not_granted')).toBe('off')
    expect(permissionView('done')).toBe('done')
  })

  test('shows the app in Finder again while an added app is waited on', () => {
    const added = { needs_app_added: true, app_path: '/Applications/Anamorphia Gallery.app', detects: true }
    expect(permissionShowsFinder(added)).toBe(true)
    expect(permissionWaitHint(added)).toBe('Drag it from Finder into the list, or use +.')
    expect(permissionShowsFinder({ needs_app_added: true, app_path: null })).toBe(false)
    expect(permissionShowsFinder({ needs_app_added: false, app_path: added.app_path })).toBe(false)
    expect(permissionWaitHint({ needs_app_added: false, app_path: null, detects: true })).toBe('Koko checks every 2 s and continues on its own.')
    expect(permissionWaitHint({ needs_app_added: false, app_path: null, detects: false })).toBe('Turn it on, then choose I’ve granted it.')
  })

  test('drops a progress update older than the one kept', () => {
    expect(isStale(undefined, { updated_at: '2026-10-23T00:00:00Z' })).toBe(false)
    expect(isStale({ updated_at: '2026-10-23T00:00:02Z' }, { updated_at: '2026-10-23T00:00:01Z' })).toBe(true)
    expect(isStale({ updated_at: '2026-10-23T00:00:01Z' }, { updated_at: '2026-10-23T00:00:01Z' })).toBe(false)
  })
})

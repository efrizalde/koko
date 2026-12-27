import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { lastStartedVersion, recordStarted, releasePage, startupDiagnostics } from './startupRecovery.ts'

test('records the last started version, rewriting only when it changes', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'koko-startup-'))
  expect(lastStartedVersion(root)).toBeNull()
  await recordStarted(root, '0.5.0', 1)
  await recordStarted(root, '0.5.0', 2)
  expect(JSON.parse(readFileSync(path.join(root, 'desktop-last-started.json'), 'utf8'))).toEqual({ version: '0.5.0', at: 1 })
  await recordStarted(root, '0.5.1', 3)
  expect(lastStartedVersion(root)).toBe('0.5.1')
  writeFileSync(path.join(root, 'desktop-last-started.json'), '{torn')
  expect(lastStartedVersion(root)).toBeNull()
})

test('diagnostics name the version, platform and error, and nothing else', () => {
  const text = startupDiagnostics({ version: '0.5.1', error: Error('kokod exited during startup.'), at: 0, lastStarted: '0.5.0' }, 'darwin arm64')
  expect(text).toBe('Koko could not start\nVersion: 0.5.1\nLast started: 0.5.0\nPlatform: darwin arm64\nTime: 1970-01-01T00:00:00.000Z\nError: kokod exited during startup.')
})

test('an older version is offered from its release page', () => {
  expect(releasePage('0.5.0')).toBe('https://github.com/efrizalde/koko/releases/tag/release-v0.5.0')
  expect(releasePage('v0.4.6')).toBe('https://github.com/efrizalde/koko/releases/tag/release-v0.4.6')
})

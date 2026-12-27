import { expect, test } from 'bun:test'
import type { BrowserStatus } from '../../../../packages/koko-client/src/types.ts'
import { browserInstallCopy } from './Browser.tsx'

const status = (patch: Partial<BrowserStatus>): BrowserStatus => ({ enabled: true, install: 'installed', version: '154.0', download_bytes: 118_000_000, ready: true, open_chats: 0, ...patch })

test('the browser row says what is happening and offers only what helps', () => {
  expect(browserInstallCopy(null)).toEqual({ description: 'Checking…' })
  expect(browserInstallCopy(status({}))).not.toHaveProperty('action')
  expect(browserInstallCopy(status({ install: 'missing' }))).toMatchObject({ action: 'Download' })
  expect(browserInstallCopy(status({ install: 'installing' })).status).toBe('Downloading…')
  expect(browserInstallCopy(status({ install: 'installing', progress: 42 })).status).toBe('Downloading, 42%')
  expect(browserInstallCopy(status({ install: 'failed', error: 'No connection.' }))).toMatchObject({ status: 'No connection.', action: 'Try again' })
  expect(browserInstallCopy(status({ install: 'unsupported' }))).not.toHaveProperty('action')
})

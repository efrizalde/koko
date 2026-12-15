import { expect, test } from 'bun:test'
import { parseSettingsDiagnosis, recoverSettings, rejectedSettings, SettingsRejectedError, type SettingsCommandRunner, type SettingsRejection } from './settingsRecovery.ts'

const rejected = {
  path: '/data/settings.json', status: 'rejected', kind: 'syntax', line: 4, column: 3,
  reason: 'The settings file is not valid JSON at line 4, column 3: a trailing comma is not allowed in JSON.',
  detail: 'trailing comma at line 4 column 3',
}
const runner = (result: { code: number; stdout: string; stderr?: string }, calls: string[][] = []): SettingsCommandRunner =>
  async (_binary, args) => { calls.push(args); return { stderr: '', ...result } }

test('a rejected settings file is diagnosed by name, line, and reason', async () => {
  const calls: string[][] = []
  const found = await rejectedSettings('/bin/kokod', '/data', runner({ code: 1, stdout: JSON.stringify(rejected) }, calls))
  expect(calls).toEqual([['--check-settings', '--json', '--data-dir', '/data']])
  expect(found?.diagnosis).toEqual(rejected as never)
  const error = new SettingsRejectedError(found!)
  expect(error.message).toContain('/data/settings.json')
  expect(error.message).toContain('line 4, column 3')
  expect(error.message).toContain('Detail: trailing comma')
})

test('healthy, missing, unreadable, and unanswerable settings offer no recovery', async () => {
  for (const stdout of [
    JSON.stringify({ path: '/data/settings.json', status: 'healthy', reason: 'The settings file is valid.' }),
    JSON.stringify({ path: '/data/settings.json', status: 'missing', reason: 'No settings file yet.' }),
    JSON.stringify({ ...rejected, kind: 'io', reason: 'Koko could not read the settings file: Permission denied' }),
    'not json',
    '',
  ]) {
    expect(await rejectedSettings('/bin/kokod', '/data', runner({ code: 1, stdout }))).toBeNull()
  }
  expect(await rejectedSettings('/bin/kokod', '/data', async () => { throw Error('spawn failed') })).toBeNull()
  expect(parseSettingsDiagnosis('{"path":1}')).toBeNull()
})

test('confirmed recovery backs up and resets through the daemon and reports the backup', async () => {
  const calls: string[][] = []
  const rejection: SettingsRejection = { diagnosis: rejected as SettingsRejection['diagnosis'], binary: '/bin/kokod', root: '/data' }
  const stdout = `${rejected.reason}\nMoved the rejected settings to /data/settings.json.rejected-20261215-114200 and wrote default settings to /data/settings.json. Start Koko again.\n`
  expect(await recoverSettings(rejection, runner({ code: 0, stdout }, calls))).toEqual({ backup: '/data/settings.json.rejected-20261215-114200' })
  expect(calls).toEqual([['--recover-settings', '--yes', '--data-dir', '/data']])
})

test('a refused recovery surfaces the daemon output and claims no backup', async () => {
  const rejection: SettingsRejection = { diagnosis: rejected as SettingsRejection['diagnosis'], binary: '/bin/kokod', root: '/data' }
  const stdout = 'Koko is running with the data folder /data. Stop it first (`koko stop-daemon`), then run recovery again.\n'
  await expect(recoverSettings(rejection, runner({ code: 1, stdout }))).rejects.toThrow('Stop it first')
})

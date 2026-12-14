import { describe, expect, test } from 'bun:test'
import { RpcCallError } from '../../../../packages/koko-client/src/client.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import { buildCrashReport, reportClipboardText, reportIssueUrl } from '../../../../packages/koko-client/src/report.ts'
import { draftFor, osLabel } from './report.ts'
import { problemProps } from './props.ts'

const fail = (problem: object) => new RpcCallError({ code: -32010, message: 'x', data: { problem } })

describe('report a problem', () => {
  test('a problem that has technical text offers a report, which opens the review', () => {
    const view = describeProblem(fail({ kind: 'internal', detail: 'boom' }), { action: 'rename the thread' })
    expect(typeof problemProps(view, {}).onReport).toBe('function')
  })

  test('the draft carries no path, user name, machine name, e-mail address or token', () => {
    const detail = 'run gh: C:\\Users\\bagus\\scoop\\shims\\gh.exe failed on SatyaMas for bagus@example.com with ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    const view = describeProblem(fail({ kind: 'internal', detail }), { action: 'load pull requests' })
    const draft = draftFor(view, { environment: { app: '0.21.8', os: 'Windows 10.0.26300', arch: 'x64' }, names: { users: ['bagus'], machines: ['SatyaMas'] } })
    const text = `${draft.title}\n${draft.body}`
    for (const leak of ['bagus', 'C:\\Users', 'SatyaMas', 'example.com', 'ghp_']) expect(text).not.toContain(leak)
    expect(draft.body).toContain('run gh: <path> failed on <machine> for <email> with <secret>')
    expect(draft.body).toContain('- Koko 0.21.8')
  })

  test('the OS is named the way a person names it', () => {
    expect(osLabel('win32', '10.0.26300')).toBe('Windows 10.0.26300')
    expect(osLabel('darwin', '25.1.0')).toBe('macOS (Darwin 25.1.0)')
    expect(osLabel('linux', '6.8.0')).toBe('Linux 6.8.0')
  })

  test('a crash draft redacts both attachments before the preview', () => {
    const crash = [
      'Koko 0.2.3 on Linux 6.8.0',
      'boom at /home/bagus/work/app.ts for bagus@example.com',
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
      'Cookie: session=firstsecretvalue; theme=secondsecretvalue',
      'fetch https://bagus:hunter2secret@example.com/path with sk-abcdefghijklmnopqrstuvwxyz012345',
      'stack C:\\Users\\bagus\\app\\main.ts and /data/people/bagus/notes.txt',
    ].join('\n')
    const log = 'token=supersecretvalue on SatyaMas\nlast line before the crash'
    const draft = buildCrashReport(
      { crash, log, titleHint: 'boom at /home/bagus/work/app.ts' },
      { app: '0.2.3', os: 'Linux 6.8.0', arch: 'x64' },
      { users: ['bagus'], machines: ['SatyaMas'], homes: ['/data/people/bagus'] },
    )
    const text = `${draft.title}\n${draft.body}`
    for (const leak of ['bagus', 'abcdefghijklmnopqrstuvwxyz', 'firstsecretvalue', 'secondsecretvalue', 'hunter2secret', 'supersecretvalue', 'SatyaMas', '/data/people']) {
      expect(text).not.toContain(leak)
    }
    expect(draft.body).toContain('**Crash**')
    expect(draft.body).toContain('**App log (last lines)**')
    expect(draft.body).toContain('last line before the crash')
    expect(draft.body).toContain('<secret>')
  })

  test('a huge crash and log fit the issue address, crash head and newest log lines kept', () => {
    const crash = ['crash head marker', ...Array.from({ length: 400 }, (_, i) => `frame ${i} ${'x'.repeat(40)}`)].join('\n')
    const log = Array.from({ length: 400 }, (_, i) => `log line ${i} ${'y'.repeat(40)}`).join('\n')
    const draft = buildCrashReport({ crash, log, titleHint: 'boom' }, { app: '0.2.3', os: 'Linux 6.8.0', arch: 'x64' }, {})
    const url = reportIssueUrl(draft)
    expect(url.length).toBeLessThanOrEqual(7000)
    // Submitting and the clipboard fallback carry identical text: the address decodes to the exact draft.
    expect(new URL(url).searchParams.get('body')).toBe(draft.body)
    expect(new URL(url).searchParams.get('title')).toBe(draft.title)
    expect(reportClipboardText(draft)).toBe(`${draft.title}\n\n${draft.body}`)
    expect(draft.body).toContain('crash head marker')
    expect(draft.body).toContain('log line 399')
    expect(draft.body).not.toContain('log line 0 ')
  })
})

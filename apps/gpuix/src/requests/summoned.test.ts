import { describe, expect, test } from 'bun:test'
import { isStale } from './progress.ts'
import { codeRuns } from './summoned.tsx'
import { loginView } from './Login.tsx'
import { lockLine, passwordCopy, passwordMeta, passwordWarning, promptCaption, recordText, requestRecord, wrongAnswerError } from '../../../../packages/koko-client/src/requestCards.ts'
import type { ApprovalDecision, ApprovalRequest, PromptRequestInput } from '../../../../packages/koko-client/src/types.ts'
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

describe('a password for a page', () => {
  const web: PromptRequestInput = { purpose: 'web_password', prompt: 'Password', secret: true, confirm: false, harness: 'Claude Code', host: 'bank.example', submits: true, attempt: 1, wait_seconds: 300 }
  const record = (input: PromptRequestInput, decision: ApprovalDecision | null) =>
    recordText(requestRecord({ id: 'a', tool_name: 'koko_askpass', input } as unknown as ApprovalRequest, decision)!)

  test('says whose it is, where it goes and what the button does', () => {
    expect(passwordCopy(web)).toMatchObject({ title: 'Your password for bank.example', send: 'Sign in', noun: 'password' })
    expect(passwordCopy({ ...web, submits: false }).send).toBe('Fill in')
    expect(passwordCopy({ ...web, purpose: 'web_code' })).toMatchObject({ title: 'Your code for bank.example', send: 'Continue' })
    expect(passwordMeta(web, 'Pay the invoice', 'Mira')).toBe('Mira asked in “Pay the invoice”. Koko types it into the page for you.')
    expect(lockLine('Mira', web)).toContain('keeps it out of what Mira sees')
    expect(lockLine('Claude')).toContain('Used once for this command')
    expect(wrongAnswerError({ ...web, attempt: 2 })).toContain('asks for it again')
  })

  test('warns only when something stands out, and quotes the page only when that says more', () => {
    expect(passwordWarning(web)).toBeNull()
    expect(passwordWarning({ ...web, embedded_in: 'shop.example' })).toBe('The field is part of shop.example, but your password goes to bank.example.')
    expect(passwordWarning({ ...web, unencrypted: true })).toContain("isn't encrypted")
    expect(passwordWarning({ ...web, purpose: 'sudo', unencrypted: true })).toBeNull()
    expect(promptCaption(web)).toBeNull()
    expect(promptCaption({ ...web, prompt: 'Studio passphrase' })).toEqual({ label: 'The page calls it', quote: 'Studio passphrase' })
    expect(promptCaption({ ...web, purpose: 'sudo', prompt: '[sudo] password for ef:' })?.label).toBe('The prompt says')
  })

  test('leaves a line that names the site, never the value', () => {
    expect(record(web, { decision: 'submit', response: { secret: '[redacted]' } })).toBe('Filled in your password for bank.example · used once')
    expect(record(web, { decision: 'deny' })).toBe("You didn't give a password for bank.example.")
    expect(record(web, { decision: 'deny', reason: 'timed out' })).toBe('Nobody typed the password for bank.example in 5 min.')
    expect(record(web, { decision: 'deny', reason: 'turn ended' })).toBe('The question for your password closed when the turn ended.')
    expect(record({ ...web, purpose: 'web_code' }, null)).toBe('Waiting for your code for bank.example')
  })
})

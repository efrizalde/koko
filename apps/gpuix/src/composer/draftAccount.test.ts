import { expect, test } from 'bun:test'
import { pickerTabs } from '../shared/lib/accountUi.ts'
import { draftAccountOn, draftProvider, draftSendAccount, type DraftProvider } from './draftAccount.ts'

// A new chat on fedora with fedora's named Claude account, switched to the Mac before the first send. The Mac
// doesn't have that account id; previously the send failed while the picker showed CLI.
const account = (instance: string, key: string | null, extra = {}) =>
  ({ provider: { kind: 'claude-code' as const, instance }, name: instance, status: 'signed_in' as const, is_default: false, projects: [], managed: true, can_sign_out: true, key, ...extra })
const fedora = [account('default', 'claude-code:me@cli.dev'), account('01a21de2', 'claude-code:work@beme.dev')]
const claude = [{ kind: 'claude-code' as const, display_name: 'Claude Code', available: true, supported_permission_modes: ['supervised'], models: [] }] as never

/** Switch the draft's machine, pick a model under the account the picker shows, and return what `threads.create` gets. */
function switchAndSend(stored: DraftProvider, mac: ReturnType<typeof account>[], defaultAccount?: string) {
  const mapped = draftAccountOn(stored, fedora, mac)!
  const settings = { default_provider: 'claude-code', providers: { 'claude-code': defaultAccount ? { default_account: defaultAccount } : {} } } as never
  const shown = draftProvider({ stored: mapped, available: claude, accounts: mac, settings })!
  // Picking a model of the same agent changes only the model: the provider stays the one shown.
  const selected = pickerTabs({ agents: claude, accounts: mac, current: shown, canPickProvider: true, starredView: false }).filter((tab) => tab.type === 'account' && tab.selected)
  return { shown, selected: selected.map((tab) => (tab as { instance: string }).instance), sent: draftSendAccount(mapped, shown) }
}

test('an account only the old machine has: the send follows the new machine’s default, which the picker shows', () => {
  const mac = [account('default', 'claude-code:other@cli.dev'), account('01a21abb', 'claude-code:home@beme.dev')]
  const { shown, selected, sent } = switchAndSend({ kind: 'claude-code', instance: '01a21de2', pinAccount: true }, mac, '01a21abb')
  expect(shown.instance).toBe('01a21abb')
  expect(selected).toEqual(['01a21abb'])
  // `pin_account` off: the Mac's daemon runs its own default, the account the picker marked.
  expect(sent).toEqual({ provider: { kind: 'claude-code', instance: 'default' }, pin: false })
})

test('the same account signed in on the new machine is kept, under that machine’s id', () => {
  const mac = [account('default', 'claude-code:other@cli.dev'), account('01a21abb', 'claude-code:work@beme.dev')]
  const { selected, sent } = switchAndSend({ kind: 'claude-code', instance: '01a21de2', pinAccount: true }, mac)
  expect(selected).toEqual(['01a21abb'])
  expect(sent).toEqual({ provider: { kind: 'claude-code', instance: '01a21abb' }, pin: true })
})

test('no default there: the CLI account, shown and sent', () => {
  const mac = [account('default', null), account('01a21abb', 'claude-code:home@beme.dev')]
  const { selected, sent } = switchAndSend({ kind: 'claude-code', instance: '01a21de2', pinAccount: true }, mac)
  expect(selected).toEqual(['default'])
  expect(sent.provider.instance).toBe('default')
})

test('a draft saved with an account this machine lacks never sends it, even without a switch', () => {
  const mac = [account('default', null)]
  const shown = draftProvider({ stored: { kind: 'claude-code', instance: '01a21de2', pinAccount: true }, available: claude, accounts: mac, settings: null })!
  expect(shown.instance).toBe('default')
  expect(draftSendAccount({ kind: 'claude-code', instance: '01a21de2', pinAccount: true }, shown).provider.instance).toBe('default')
})

test('ACP agents never fall back to default and always pin their instance', async () => {
  const { draftModelKey } = await import('./draftAccount.ts')
  const acpStatus = { kind: 'acp' as const, display_name: 'ACP agents', available: true, supported_permission_modes: ['supervised'], models: [], instances: ['copilot'] } as never
  const copilot = { provider: { kind: 'acp' as const, instance: 'copilot' }, name: 'GitHub Copilot', status: 'unknown' as const, is_default: false, projects: [], managed: true, can_sign_out: false }
  const picked = draftProvider({ stored: { kind: 'acp', instance: 'default', pinAccount: false }, available: [acpStatus, ...claude], accounts: [copilot], settings: null })!
  expect(picked).toEqual({ kind: 'acp', instance: 'copilot' })
  expect(draftSendAccount({ kind: 'acp', instance: 'copilot', pinAccount: false }, picked)).toEqual({ provider: { kind: 'acp', instance: 'copilot' }, pin: true })
  // With no ACP account listed yet, never invent acp:default.
  const withoutAccounts = draftProvider({ stored: { kind: 'acp', instance: 'default', pinAccount: false }, available: [acpStatus, ...claude], accounts: [], settings: null })!
  expect(withoutAccounts).toEqual({ kind: 'claude-code', instance: 'default' })
  expect(draftModelKey({ kind: 'acp', instance: 'copilot' })).toBe('acp:copilot')
  expect(draftModelKey({ kind: 'acp', instance: 'goose' })).toBe('acp:goose')
  expect(draftModelKey({ kind: 'codex', instance: 'default' })).toBe('codex')
})

// Settings › Agent providers › Antigravity (ADE-111). This computer's own login, two ways in: a Gemini API key first (the provider
// environment `GEMINI_API_KEY`, which the daemon keeps in its secret store), then its terminal login: Google sign-in through
// `agy` in a terminal, behind the one-time notice, asked for by name. More Google accounts are added in Settings › Accounts,
// each with a profile of its own.
import { toastProblem } from '../problems/toast.ts'
import { useState } from 'react'
import { GEMINI_API_KEY_ENV } from '../../../../packages/koko-client/src/antigravity.ts'
import { signInTerminals } from '../accounts/actions.ts'
import { primaryId } from '../accounts/store.ts'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextField } from '../kit/Field.tsx'
import { useNav } from '../nav/store.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { updateProviderSettings, useAccounts } from '../usage/accounts.ts'
import { antigravitySpoken } from './antigravitySpoken.ts'
import { Row, Section } from './controls.tsx'
import { latestError, latestSettings, updateSettings, useSettings } from './store.ts'

export function AntigravitySetup() {
  const available = useNav((s) => s.providers.some((p) => p.kind === 'antigravity'))
  const { settings } = useSettings()
  const accounts = useAccounts('antigravity')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null)
  if (!available) return null
  const hasKey = !!settings?.providers.antigravity?.env?.[GEMINI_API_KEY_ENV]
  const own = accounts.find((a) => a.provider.instance === 'default' && a.status === 'signed_in')
  const email = own?.identity?.email
  const signedIn = !!own
  const announcer = <div testId="antigravity-announcer" role="status" aria-live="polite" aria-label={antigravitySpoken({ available, busy, signedIn, email })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />

  const writeKey = async (value: string | null) => {
    setBusy(value ? 'save' : 'remove')
    try {
      await updateProviderSettings('antigravity', (current) => {
        const env = { ...current.env }
        if (value) env[GEMINI_API_KEY_ENV] = value
        else delete env[GEMINI_API_KEY_ENV]
        return { ...current, env }
      })
      setKey('')
      toast.success(value ? 'Gemini API key saved' : 'Gemini API key removed')
    } catch (error) {
      toastProblem(error, { action: 'update the Gemini API key' })
    } finally {
      setBusy(null)
    }
  }

  const toolsOn = settings?.antigravity?.koko_tools ?? true
  const setTools = async (koko_tools: boolean) => {
    await updateSettings({ antigravity: { ...(latestSettings()?.antigravity ?? {}), koko_tools } })
    // The daemon refuses the switch when another program already uses the name `koko`; say why.
    const failed = latestError()
    if (failed) toastProblem(failed.error, { action: 'change Koko tools', id: 'settings-save' })
  }

  return (<>
    {announcer}
    <Section id="antigravity" title="Antigravity">
      <Row title="Use a Gemini API key" description={hasKey ? 'A key is saved on this machine. Antigravity uses it for every chat.' : 'Paste a key from Google AI Studio. It stays on this machine.'}>
        {hasKey ? (
          <Button testId="antigravity-key-remove" disabled={busy !== null} onClick={() => void writeKey(null)}>Remove key</Button>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <TextField testId="antigravity-key" label="Gemini API key" secure placeholder="AIza…" value={key} onChange={setKey} onSubmit={() => { if (key.trim() && !busy) void writeKey(key.trim()) }} width={200} />
            <Button testId="antigravity-key-save" variant="primary" busy={busy === 'save'} disabled={busy !== null || !key.trim()} onClick={() => void writeKey(key.trim())}>Save key</Button>
          </div>
        )}
      </Row>
      <Row title="Terminal login" description={signedIn ? (email ? `Signed in as ${email}` : 'Signed in') : 'Opens Antigravity in a terminal so you can finish in your browser.'}>
        <Button testId="antigravity-signin" variant={signedIn ? 'secondary' : 'primary'} onClick={() => signInTerminals('antigravity', [{ machineId: primaryId(), machine: activeEnvironment().name }])}>
          {signedIn ? 'Sign in again' : 'Sign in with Google'}
        </Button>
      </Row>
      <Row title="Koko tools" description="Lets Antigravity use Koko's notes, tasks and agents. Koko adds one MCP server to Antigravity.">
        <Switch aria-label="Koko tools" testId="antigravity-koko-tools" checked={toolsOn} onCheckedChange={(on) => void setTools(on)} />
      </Row>
    </Section>
  </>)
}

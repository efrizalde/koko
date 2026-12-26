// Settings › Agent providers › Antigravity (ADE-111). This computer's own login, two ways in: a Gemini API key first (the provider
// environment `GEMINI_API_KEY`, which the daemon keeps in its secret store), then its terminal login: Google sign-in through
// `agy` in a terminal, behind the one-time notice, asked for by name. More Google accounts are added in Settings › Accounts,
// each with a profile of its own.
import { toastProblem } from '../problems/toast.ts'
import { GEMINI_API_KEY_ENV } from '../../../../packages/koko-client/src/antigravity.ts'
import { signInTerminals } from '../accounts/actions.ts'
import { primaryId } from '../accounts/store.ts'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { useNav } from '../nav/store.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { useAccounts } from '../usage/accounts.ts'
import { ApiKeyRow } from './ApiKeyRow.tsx'
import { Row, Section } from './controls.tsx'
import { latestError, latestSettings, updateSettings, useSettings } from './store.ts'

export function AntigravitySetup() {
  const available = useNav((s) => s.providers.some((p) => p.kind === 'antigravity'))
  const { settings } = useSettings()
  const accounts = useAccounts('antigravity')
  if (!available) return null
  const own = accounts.find((a) => a.provider.instance === 'default' && a.status === 'signed_in')
  const email = own?.identity?.email
  const signedIn = !!own

  const toolsOn = settings?.antigravity?.koko_tools ?? true
  const setTools = async (koko_tools: boolean) => {
    await updateSettings({ antigravity: { ...(latestSettings()?.antigravity ?? {}), koko_tools } })
    // The daemon refuses the switch when another program already uses the name `koko`; say why.
    const failed = latestError()
    if (failed) toastProblem(failed.error, { action: 'change Koko tools', id: 'settings-save' })
  }

  return (
    <Section id="antigravity" title="Antigravity">
      <ApiKeyRow
        kind="antigravity"
        variable={GEMINI_API_KEY_ENV}
        name="Gemini API key"
        saved="A key is saved on this machine. Antigravity uses it for every chat."
        empty="Paste a key from Google AI Studio. It stays on this machine."
        placeholder="AIza…"
      />
      <Row title="Terminal login" description={signedIn ? (email ? `Signed in as ${email}` : 'Signed in') : 'Opens Antigravity in a terminal so you can finish in your browser.'}>
        <Button testId="antigravity-signin" variant={signedIn ? 'secondary' : 'primary'} onClick={() => signInTerminals('antigravity', [{ machineId: primaryId(), machine: activeEnvironment().name }])}>
          {signedIn ? 'Sign in again' : 'Sign in with Google'}
        </Button>
      </Row>
      <Row title="Koko tools" description="Lets Antigravity use Koko's notes, tasks and agents. Koko adds one MCP server to Antigravity.">
        <Switch aria-label="Koko tools" testId="antigravity-koko-tools" checked={toolsOn} onCheckedChange={(on) => void setTools(on)} />
      </Row>
    </Section>
  )
}

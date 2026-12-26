// Settings › Agent providers › Muse Code: the key it can use instead of a Meta sign-in, which is in Settings › Accounts.
import { useNav } from '../nav/store.ts'
import { ApiKeyRow } from './ApiKeyRow.tsx'
import { Section } from './controls.tsx'

export function MuseSetup() {
  if (!useNav((s) => s.providers.some((p) => p.kind === 'muse' && p.available))) return null
  return (
    <Section id="muse" title="Muse Code">
      <ApiKeyRow
        kind="muse"
        variable="META_API_KEY"
        name="Meta API key"
        saved="A key is saved on this machine. Muse Code uses it instead of your Meta sign-in, and Meta bills the key."
        empty="Bills the key instead of your Meta plan. It stays on this machine."
      />
    </Section>
  )
}

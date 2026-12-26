// An API key an agent uses instead of its sign-in. It is a variable of the agent's environment in Koko's settings, which the
// daemon keeps in its secret store.
import { useState } from 'react'
import type { ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { updateProviderSettings } from '../usage/accounts.ts'
import { Row } from './controls.tsx'
import { useSettings } from './store.ts'

export function ApiKeyRow({ kind, variable, name, saved, empty, placeholder, onBusyChange }: {
  kind: ProviderKind
  /** The environment variable the agent reads. */
  variable: string
  /** "Gemini API key". */
  name: string
  /** The row's description while a key is saved, and while none is. */
  saved: string
  empty: string
  placeholder?: string
  /** Reports the key write in flight, for a spoken line beside the row. */
  onBusyChange?: (busy: 'save' | 'remove' | null) => void
}) {
  const { settings } = useSettings()
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const hasKey = !!settings?.providers[kind]?.env?.[variable]

  const write = async (value: string | null) => {
    setBusy(true)
    onBusyChange?.(value ? 'save' : 'remove')
    try {
      await updateProviderSettings(kind, (current) => {
        const env = { ...current.env }
        if (value) env[variable] = value
        else delete env[variable]
        return { ...current, env }
      })
      setKey('')
      toast.success(value ? `${name} saved` : `${name} removed`)
    } catch (error) {
      toastProblem(error, { action: `update the ${name}` })
    } finally {
      setBusy(false)
      onBusyChange?.(null)
    }
  }

  return (
    <Row title={`Use a ${name}`} description={hasKey ? saved : empty}>
      {hasKey ? (
        <Button testId={`${kind}-key-remove`} disabled={busy} onClick={() => void write(null)}>Remove key</Button>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <TextField testId={`${kind}-key`} label={name} secure placeholder={placeholder} value={key} onChange={setKey} onSubmit={() => { if (key.trim() && !busy) void write(key.trim()) }} width={200} />
          <Button testId={`${kind}-key-save`} variant="primary" busy={busy} disabled={busy || !key.trim()} onClick={() => void write(key.trim())}>Save key</Button>
        </div>
      )}
    </Row>
  )
}

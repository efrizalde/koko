// The armed harness switch (#218): picking another harness on an ordinary
// thread changes nothing yet. This row above the composer names the pending
// target and what the next send does, with Cancel leaving everything as it
// was. Compact at rest like the other composer trays; the detail is one line.
import { useState } from 'react'
import { armedHarnessSwitchLabel } from '../../../../packages/koko-client/src/harnessSwitch.ts'
import type { SessionTarget, Thread } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { TrayFrame } from './Tray.tsx'

export function ArmedSwitch({ thread, target, onCancel }: {
  thread: Pick<Thread, 'provider'>
  target: SessionTarget
  onCancel: () => Promise<void>
}) {
  const t = useTheme()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <TrayFrame testId="armed-harness-switch">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexGrow: 1, paddingLeft: 4, paddingRight: 2, minHeight: 28 }}>
        <ProviderMark kind={target.provider.kind} size={13} />
        <Label color={error ? t.red : t.textSecondary} size={12.5} lineHeight={17} truncate style={{ flexGrow: 1, minWidth: 0 }}>
          {error || armedHarnessSwitchLabel(thread, target)}
        </Label>
        <Button
          variant="ghost"
          size="sm"
          testId="armed-harness-switch-cancel"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setError('')
            void onCancel()
              .catch((e) => setError(e instanceof Error ? e.message : 'Could not cancel the switch.'))
              .finally(() => setBusy(false))
          }}
        >
          Cancel
        </Button>
      </div>
    </TrayFrame>
  )
}

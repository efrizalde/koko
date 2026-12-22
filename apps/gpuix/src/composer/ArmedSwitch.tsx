// The pending next-turn pick (#496, armed harness switch #218): picking
// another model, account or harness on an ordinary thread changes nothing
// yet. This row above the composer names current and next distinctly (and,
// for another harness, what the next send does), with Cancel leaving
// everything as it was. Compact at rest like the other composer trays; the
// detail is one line. Once that send is in flight the switch is executing
// inside it, so the same row says the handoff is being written and Cancel
// goes away until the send settles: there is nothing left to cancel, and a
// slow previous harness reads as work, not a stuck send.
import { useState } from 'react'
import { armedHarnessSwitchLabel, harnessSwitchExecuting, harnessSwitchProgressLabel, pendingNextTurnLabel } from '../../../../packages/koko-client/src/harnessSwitch.ts'
import type { SessionTarget, Thread, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { usePendingSends } from './pending.ts'
import { TrayFrame } from './Tray.tsx'

export function ArmedSwitch({ threadId, thread, target, onCancel }: {
  threadId: ThreadId
  thread: Pick<Thread, 'provider' | 'model' | 'effort'>
  target: SessionTarget
  onCancel: () => Promise<void>
}) {
  const t = useTheme()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const harnessSwitch = target.provider.kind !== thread.provider.kind
  const executing = harnessSwitch && harnessSwitchExecuting(usePendingSends(threadId))
  return (
    <TrayFrame testId="armed-harness-switch">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexGrow: 1, paddingLeft: 4, paddingRight: 2, minHeight: 28 }}>
        <ProviderMark kind={target.provider.kind} size={13} />
        <Label color={!executing && error ? t.red : t.textSecondary} size={12.5} lineHeight={17} truncate style={{ flexGrow: 1, minWidth: 0 }}>
          {executing ? harnessSwitchProgressLabel(target) : error || (harnessSwitch ? armedHarnessSwitchLabel(thread, target) : pendingNextTurnLabel(thread, target))}
        </Label>
        {executing ? (
          <Spinner size={12} color={t.textSecondary} label="Switching harness" testId="armed-harness-switch-progress" />
        ) : (
          <Button
            variant="ghost"
            size="sm"
            testId="armed-harness-switch-cancel"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setError('')
              void onCancel()
                .catch(() => setError('Could not cancel that pick. Try again.'))
                .finally(() => setBusy(false))
            }}
          >
            Cancel
          </Button>
        )}
      </div>
    </TrayFrame>
  )
}

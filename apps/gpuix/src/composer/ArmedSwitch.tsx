// The pending next-turn pick (#496, armed harness switch #218): picking
// another model, account or harness on an ordinary thread changes nothing
// yet. This row above the composer names current and next distinctly (and,
// for another harness, what the next send does), with Cancel leaving
// everything as it was. Compact at rest like the other composer trays; the
// detail is one line. Once that send is in flight the switch is executing
// inside it, so the same row says the handoff is being written and Cancel
// goes away until the send settles: there is nothing left to cancel, and a
// slow previous harness reads as work, not a stuck send.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { armedHarnessSwitchLabel, harnessSwitchExecuting, harnessSwitchProgressLabel, pendingNextTurnLabel, sameHarness } from '../../../../packages/koko-client/src/harnessSwitch.ts'
import type { AccountSummary, ProviderInstance, SessionTarget, Thread, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { accountDisplayName, accountFor } from '@/lib/accounts'
import { Button } from '../kit/Button.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import {
  ARMED_SWITCH_CANCEL_ERROR,
  armedSwitchIdentity,
  armedSwitchScope,
  armedSwitchSpoken,
  beginArmedSwitchCancel,
  claimArmedSwitchExecuting,
  failArmedSwitchCancel,
  getArmedSwitchState,
  mountArmedSwitch,
  subscribeArmedSwitch,
  succeedArmedSwitchCancel,
  unmountArmedSwitch,
} from './armedSwitchSpoken.ts'
import { modelNameIn, threadModels } from './modelName.ts'
import { usePendingSends } from './pending.ts'
import { useComposer } from './store.ts'
import { TrayFrame } from './Tray.tsx'

export function ArmedSwitch({ threadId, machineId, armedSwitchId, thread, target, accounts, onCancel }: {
  threadId: ThreadId
  machineId?: string
  armedSwitchId?: string | null
  thread: Pick<Thread, 'provider' | 'model' | 'effort'>
  target: SessionTarget
  accounts: readonly AccountSummary[]
  onCancel: () => Promise<void>
}) {
  const t = useTheme()
  const instance = useId()
  const scope = armedSwitchScope(machineId, threadId)
  const identity = armedSwitchIdentity(thread, target, armedSwitchId)
  const state = useSyncExternalStore(subscribeArmedSwitch, () => getArmedSwitchState(scope))
  const harnessSwitch = !sameHarness(thread.provider, target.provider)
  const nameOf = (provider: ProviderInstance) =>
    provider.kind === 'acp'
      ? accountFor(accounts, provider.kind, provider.instance)?.name ?? PROVIDER_LABEL.acp
      : PROVIDER_LABEL[provider.kind]
  const models = useComposer((d) => threadModels(d, threadId, target.provider, machineId))
  const pending = usePendingSends(threadId)
  const executing = harnessSwitch && harnessSwitchExecuting(pending)
  const executingSend = executing ? pending.find((send) => send.state === 'sending')?.id ?? null : null
  const [executingSpeaker, setExecutingSpeaker] = useState(false)
  const busy = state.phase === 'canceling'
  // A different pick shown while the previous cancel settles keeps
  // Cancel disabled, with the reason in its accessible name and in
  // the spoken line, instead of a silent disabled control.
  const busyOtherPick = busy && state.identity !== identity
  const error = state.phase === 'failed' && state.identity === identity && !state.superseded ? ARMED_SWITCH_CANCEL_ERROR : ''
  const spoken = armedSwitchSpoken(state, instance, identity, executing)

  useEffect(() => {
    mountArmedSwitch(scope, instance, identity)
    return () => unmountArmedSwitch(scope, instance)
  }, [scope, instance, identity])

  useEffect(() => {
    setExecutingSpeaker(claimArmedSwitchExecuting(scope, instance, executingSend))
  }, [scope, instance, executingSend])

  return (
    <TrayFrame testId="armed-harness-switch">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexGrow: 1, paddingLeft: 4, paddingRight: 2, minHeight: 28 }}>
        <ProviderMark kind={target.provider.kind} size={13} />
        <Label color={!executing && error ? t.red : t.textSecondary} size={12.5} lineHeight={17} truncate style={{ flexGrow: 1, minWidth: 0 }}>
          {executing ? harnessSwitchProgressLabel(target, nameOf) : error || (harnessSwitch ? armedHarnessSwitchLabel(thread, target, nameOf) : pendingNextTurnLabel(thread, target, {
            account: ({ kind, instance }) => accountDisplayName(instance, accountFor(accounts, kind, instance)?.name),
            model: (model) => modelNameIn(models, model),
            effort: formatEffort,
          }))}
        </Label>
        <div testId="armed-switch-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        {executing ? (
          <div aria-hidden={!executingSpeaker || undefined} style={{ display: 'flex' }}>
            <Spinner size={12} label={harnessSwitchProgressLabel(target, nameOf)} testId="armed-harness-switch-progress" />
          </div>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            testId="armed-harness-switch-cancel"
            label={busyOtherPick ? 'Cancel unavailable while the previous pick is canceling' : undefined}
            disabled={busy}
            onClick={() => {
              const attempt = beginArmedSwitchCancel(scope, instance, identity)
              if (attempt === null) return
              void onCancel().then(
                () => succeedArmedSwitchCancel(scope, attempt),
                () => failArmedSwitchCancel(scope, attempt),
              )
            }}
          >
            Cancel
          </Button>
        )}
      </div>
    </TrayFrame>
  )
}

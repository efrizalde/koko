// "Hand off to another agent" (`views/Handoff.tsx`): pick an installed agent and
// start a new thread in the same project, seeded with the conversation so far.
import { useControls } from '../kit/controls.ts'
import { Spinner } from '../kit/Spinner.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { useRef, useState } from 'react'
import { Icon } from '../icons.tsx'
import { useApp } from '../state.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { revealTransform, SwapOnChange } from '../motion/kit.tsx'
import { handOff } from './actions.ts'
import { N } from './glyphs.ts'
import { handoffSpoken } from './handoffSpoken.ts'
import { Dialog, DialogHeader, muted } from './overlay.tsx'
import { getNav, setNav, useNav, type NavState } from './store.ts'
import type { ProviderKind, ProviderModel } from '../../../../packages/koko-client/src/types.ts'
import { selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'
import { useComposer } from '../composer/store.ts'
import { useAcpIcons } from '../settings/acpIcons.ts'

/** The target row's trailing slot: the arrow fades in with a 4px slide on hover and out over 100 ms (`t-reveal`); the loader swaps in for it when the hand-off starts (`IconSwap`). */
export function HandoffTrailing({ busy, hover, decorative = false }: { busy: boolean; hover: boolean; decorative?: boolean }) {
  const t = useTheme()
  return (
    <SwapOnChange kind="icon" active={busy ? 'busy' : 'idle'} style={{ width: 16, height: 16, flexShrink: 0 }}>
      {busy ? (decorative ? <div aria-hidden style={{ display: 'flex', pointerEvents: 'none' }}><Spinner size={14} /></div> : <Spinner size={14} label="Handing off" />) : (
        <div paintTransform={revealTransform(hover)} style={{ display: 'flex' }}>
          <Icon source={N.arrowRight} size={14} color={muted(t, 1)} />
        </div>
      )}
    </SwapOnChange>
  )
}

export function HandoffDialog() {
  const handoff = useNav((s) => s.handoff)
  if (!handoff) return null
  return <HandoffBody key={`${handoff.threadId}:${handoff.target ?? ''}`} handoff={handoff} />
}

function HandoffBody({ handoff }: { handoff: NonNullable<NavState['handoff']> }) {
  const { threadId, target } = handoff
  const t = useTheme()
  const c = useControls()
  const providers = useNav((s) => s.providers)
  const accounts = useComposer((s) => s.accounts)
  const acpAgents = useComposer((s) => s.acpAgents)
  const thread = useNav((s) => s.children[threadId])
  const [busy, setBusy] = useState<string | null>(null)
  const [busyName, setBusyName] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const [focused, setFocused] = useState<string | null>(null)
  const inFlight = useRef(false)
  const listed = useApp((s) => s.threads.find((x) => x.id === threadId))
  const current = thread ?? listed
  const kind = current?.provider.kind
  const instance = current?.provider.instance
  const choices = selectableProviders(providers).flatMap<{ key: string; kind: ProviderKind; instance: string; name: string; model?: ProviderModel; registryId: string | null }>((p) => {
    if (!p.available) return []
    if (p.kind === 'acp') {
      return accounts
        .filter((a) => a.provider.kind === 'acp' && a.provider.instance !== 'default' && !(kind === 'acp' && a.provider.instance === instance))
        .map((a) => ({
          key: `acp:${a.provider.instance}`,
          kind: p.kind,
          instance: a.provider.instance,
          name: a.name,
          model: undefined,
          registryId: acpAgents.find((x) => x.instance === a.provider.instance)?.agent.registry_id ?? null,
        }))
    }
    if (p.kind === kind) return []
    const model = p.models?.find((m) => m.is_default) ?? p.models?.[0]
    return [{ key: p.kind, kind: p.kind, instance: 'default', name: p.display_name, model, registryId: null }]
  })
  const acpIcons = useAcpIcons(choices.flatMap((choice) => (choice.registryId ? [choice.registryId] : [])))
  const close = () => {
    if (!inFlight.current && getNav().handoff === handoff) setNav({ handoff: null })
  }
  return (
    <Dialog onClose={close} width={448} testId="handoff-dialog">
      <DialogHeader
        title="Hand off to another agent"
        description="Starts a new thread in the same project. The new agent gets the conversation so far and continues from there."
        onClose={close}
      />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 20 }}>
        <div testId="handoff-announcer" role="status" aria-live="polite" aria-label={handoffSpoken({ error, busyName })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        {choices.length === 0 && <Label color={muted(t, 1)}>No other agent is installed in this environment.</Label>}
        {choices.map((choice) => {
          const model = choice.model
          const iconSvg = choice.registryId ? acpIcons[choice.registryId] : undefined
          const lit = busy === choice.key || target === choice.kind || hover === choice.key || focused === choice.key
          const pick = async () => {
            if (inFlight.current) return
            inFlight.current = true
            setBusy(choice.key)
            setBusyName(choice.name)
            setError(null)
            try {
              await handOff(threadId, { kind: choice.kind, instance: choice.instance }, model?.id)
              if (getNav().handoff === handoff) setNav({ handoff: null })
            } catch (e) {
              if (getNav().handoff === handoff) setError(problemSentence(e, { action: 'hand off' }))
            } finally {
              inFlight.current = false
              setBusy(null)
              setBusyName(null)
            }
          }
          return (
            <div
              key={choice.key}
              testId={`handoff-${choice.kind === 'acp' ? choice.key.replace(':', '-') : choice.kind}`}
              role="button"
              tabIndex={busy ? -1 : 0}
              aria-label={model ? `Hand off to ${choice.name}, ${model.display_name}` : `Hand off to ${choice.name}`}
              aria-disabled={busy ? true : undefined}
              onMouseEnter={() => setHover(choice.key)}
              onMouseLeave={() => setHover((h) => (h === choice.key ? null : h))}
              onFocus={() => setFocused(choice.key)}
              onBlur={() => setFocused((f) => (f === choice.key ? null : f))}
              onClick={() => void pick()}
              onKeyDown={(e) => {
                if (e.key === 'enter' || e.key === 'space') void pick()
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                paddingLeft: 10,
                paddingRight: 10,
                paddingTop: 6,
                paddingBottom: 6,
                borderRadius: 10,
                cursor: busy ? 'default' : 'pointer',
                opacity: busy && busy !== choice.key ? 0.5 : 1,
                ...(lit ? { backgroundColor: t.buttonSecondaryHover } : {}),
                ...(busy ? {} : { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }),
              }}
            >
              {iconSvg ? <svg source={iconSvg} style={{ width: 16, height: 16, flexShrink: 0, color: t.text, pointerEvents: 'none' }} /> : <ProviderMark kind={choice.kind} size={16} />}
              <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
                <Label color={t.text} truncate>
                  {choice.name}
                </Label>
                {model && (
                  <Label color={muted(t, 1)} size={13} truncate>
                    {model.display_name}
                  </Label>
                )}
              </div>
              <HandoffTrailing busy={busy === choice.key} hover={hover === choice.key || focused === choice.key} decorative />
            </div>
          )
        })}
        {error && (
          <Label color={t.red} size={13}>
            {error}
          </Label>
        )}
      </div>
    </Dialog>
  )
}

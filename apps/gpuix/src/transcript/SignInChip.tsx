// "Sign in to GitHub" at the trailing edge of a finished tool row whose output says the CLI is signed out (`loginRecipes.ts`). The
// daemon has no user-started sign-in card, so a click queues a message asking the agent to raise `koko_request_login` and retry.
// One chip per CLI and turn (the latest failure), worked out once per turn in `Turn.tsx`.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { signInRequestMessage, type LoginRecipe } from '../../../../packages/koko-client/src/loginRecipes.ts'
import { sendToThread } from '../composer/store.ts'
import { HoverCard } from '../kit/HoverCard.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { DURATION, EASE } from '../motion/kit.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { agentName } from '../requests/model.ts'
import { threadProvider } from '../requests/actions.ts'
import { serviceMark } from '../requests/glyphs.ts'
import { CodeText } from '../requests/summoned.tsx'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { machineOfThreadId, useApp } from '../state.ts'
import {
  beginSignInChip,
  claimSignInChipLine,
  failSignInChip,
  finishSignInChipLine,
  markSignInChipDelivered,
  mountSignInChip,
  releaseSignInChipLine,
  signInChipPhase,
  signInChipSpokenVersion,
  subscribeSignInChipSpoken,
  succeedSignInChip,
  type SignInChipLine,
} from './signInChipSpoken.ts'
import { reportError } from './store.ts'

const EASE_OUT = [...EASE.out] as [number, number, number, number]

export function SignInChip({ callId, threadId, recipe }: { callId: string; threadId: string; recipe: LoginRecipe }) {
  const t = useTheme()
  const selectedMachineId = useApp((s) => (s.selectedId === threadId ? s.selectedMachineId : undefined))
  // Pin the machine with the row: switching the pane away must not move a
  // busy or done claim to another identity while the chip stays mounted.
  // After a thread move the chip remounts under the new machine and the
  // claim migrates to it when no chip is left under the old machine.
  const identity = useMemo(
    () => ({ machineId: machineOfThreadId(threadId, selectedMachineId), threadId, callId }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadId, callId],
  )
  const version = useSyncExternalStore(subscribeSignInChipSpoken, signInChipSpokenVersion, signInChipSpokenVersion)
  const phase = signInChipPhase(identity)
  const done = phase === 'done'
  const busy = phase === 'busy'
  const owner = useMemo(() => Symbol('sign-in-chip-announcer'), [])
  const [line, setLine] = useState<SignInChipLine | null>(null)
  const [spoken, setSpoken] = useState('')
  const current = useRef<SignInChipLine | null>(null)
  current.current = line
  useEffect(() => mountSignInChip(owner, identity), [owner, identity])
  useEffect(() => {
    const next = claimSignInChipLine(owner, identity)
    setLine((held) => (held?.id === next?.id ? held : next))
  }, [owner, identity, version])
  useEffect(() => {
    if (!line) {
      setSpoken('')
      return
    }
    setSpoken('')
    let hold: ReturnType<typeof setTimeout> | undefined
    const deliver = setTimeout(() => {
      if (!markSignInChipDelivered(owner, line.id)) return
      setSpoken(line.text)
      hold = setTimeout(() => finishSignInChipLine(owner, line.id), 600)
    }, 50)
    return () => {
      clearTimeout(deliver)
      if (hold) clearTimeout(hold)
    }
  }, [line, owner])
  useEffect(() => () => {
    if (current.current) releaseSignInChipLine(owner, current.current.id)
  }, [owner])
  // `t-chip-appear`: opacity and a 0.96 scale at the chip, decided on mount (a row scrolled back into view does not replay it).
  const [enter] = useState(() => !PATCHED_NATIVE ? undefined : REDUCED_MOTION
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: DURATION.quick, ease: EASE_OUT } }
    : { initial: { opacity: 0, scale: 0.96 }, animate: { opacity: 1, scale: 1 }, transition: { duration: DURATION.quick, ease: EASE_OUT } })
  const agent = agentName(threadProvider(threadId))
  const Agent = agent.charAt(0).toUpperCase() + agent.slice(1)
  const ask = async () => {
    const attempt = beginSignInChip(identity, Agent, recipe.service)
    if (attempt === null) return
    try {
      await sendToThread(threadId, { parts: [{ type: 'text', text: signInRequestMessage(recipe) }] }, 'queue')
      succeedSignInChip(identity, attempt, Agent, recipe.service)
    } catch (e) {
      failSignInChip(identity, attempt)
      reportError(`Unable to ask ${agent} to sign in. Try again`, e)
    }
  }
  const chip = (
    <div paintTransform={enter} style={{ display: 'flex', flexShrink: 0 }}>
      <PickerChip size="sm" selected={!done} chevron={false} icon={serviceMark(recipe.cli)} motion="signIn" disabled={busy || done} onClick={() => void ask()} testId={`sign-in-chip-${callId}`} label={done ? `Asked ${Agent} to sign in to ${recipe.service}` : `Sign in to ${recipe.service}`}>
        {done ? `Asked ${Agent} to sign in` : `Sign in to ${recipe.service}`}
      </PickerChip>
    </div>
  )
  return (
    <>
    <div testId={`sign-in-chip-announcer-${callId}`} role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <HoverCard width={290} side="bottom" align="end" testId={`sign-in-chip-card-${callId}`} trigger={chip}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Label color={t.text} size={13} lineHeight={18} weight={600}>{`Sign in to ${recipe.service}`}</Label>
        <CodeText text={`Asks ${Agent} to open the sign-in card for the \`${recipe.cli}\` CLI, then retry what failed.`} />
      </div>
    </HoverCard>
    </>
  )
}

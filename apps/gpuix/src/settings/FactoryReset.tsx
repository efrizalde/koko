// Settings → Storage → Reset Koko: erase everything Koko keeps on this computer and start again at onboarding.
// The red button opens a dialog with two steps: "Reset Koko?" (No / Yes), then, in the same dialog, typing `reset` enables
// the button that runs it. The second step grows in place (the field opens, the words and buttons cross-swap). While it
// runs the button names what it is doing and the dialog can't be dismissed; on success the app quits and a fresh copy
// starts at onboarding (`shell/factoryResetRun.ts`). A failure keeps the dialog open with the reason; nothing is erased.
import { useState } from 'react'
import { AlertDialog, AlertDialogFooter, AlertDialogHeader } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Collapse, SwapOnChange } from '../motion/kit.tsx'
import { muted } from '../composer/Menu.tsx'
import { osLabels } from '../platform/os.ts'
import { factoryReset, type ResetPhase } from '../shell/factoryResetRun.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section } from './controls.tsx'
import { factoryResetSpoken } from './factoryResetSpoken.ts'

/** The word to type. */
export const RESET_WORD = 'reset'
export type ResetStep = 'closed' | 'confirm' | 'type' | 'running'
/** Whether the typed text enables the button: the word itself, ignoring case and surrounding spaces. */
export const resetWordMatches = (typed: string) => typed.trim().toLowerCase() === RESET_WORD

const PHASE_LABEL: Record<ResetPhase, string> = { windows: 'Closing other windows…', daemon: 'Stopping Koko…', restarting: 'Restarting…' }
const LEFT = { justifyContent: 'flex-start', alignItems: 'flex-start', width: '100%' } as const

export function FactoryReset({ run = factoryReset }: { run?: typeof factoryReset }) {
  const t = useTheme()
  const [step, setStep] = useState<ResetStep>('closed')
  const [typed, setTyped] = useState('')
  const [phase, setPhase] = useState<ResetPhase | null>(null)
  const [error, setError] = useState<string | null>(null)
  const here = osLabels().onThisComputer
  const matches = resetWordMatches(typed)
  const running = step === 'running'
  const typing = step === 'type' || running

  const open = () => { setTyped(''); setError(null); setPhase(null); setStep('confirm') }
  const close = () => { if (!running) setStep('closed') }
  const start = () => {
    if (!matches || running) return
    setStep('running'); setError(null)
    run(setPhase).catch((failure: unknown) => {
      setStep('type'); setPhase(null)
      setError(failure instanceof Error && failure.message ? failure.message : 'Reset stopped. Nothing was erased.')
    })
  }

  const title = typing ? `Type “${RESET_WORD}” to erase everything` : 'Reset Koko?'
  const description = typing
    ? 'Agents and terminals stop, everything is erased, and Koko restarts at setup.'
    : `This erases every thread, project, worktree, machine, setting and sign-in Koko keeps ${here}. It can’t be undone.`

  return <>
    <div testId="factory-reset-announcer" role="status" aria-live="polite" aria-label={factoryResetSpoken({ running, phaseLabel: phase ? PHASE_LABEL[phase] : null, error })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section title="Reset Koko">
      <Row title="Reset Koko" description={`Erase everything Koko keeps ${here} and start again from setup.`}>
        <Button testId="factory-reset" variant="destructive" onClick={open}>Reset Koko</Button>
      </Row>
    </Section>
    <AlertDialog open={step !== 'closed'} onOpenChange={(next) => { if (!next) close() }} width={448} testId="factory-reset-dialog">
      <div testId={`factory-reset-${step}`} style={{ display: 'flex', flexDirection: 'column' }}>
        <AlertDialogHeader>
          <SwapOnChange active={typing ? 'type' : 'confirm'} style={LEFT} innerStyle={{ ...LEFT, flexDirection: 'column', gap: 6 }}>
            <Label color={t.text} size={18} lineHeight={22.5} weight={600}>{title}</Label>
            <Label color={muted(t, 1)} size={14} lineHeight={19.25}>{description}</Label>
          </SwapOnChange>
        </AlertDialogHeader>
        <Collapse open={typing} testId="factory-reset-panel">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}>
            <TextField
              label={`Type ${RESET_WORD} to confirm`} testId="factory-reset-input" size="lg" mono autoFocus
              value={typed} placeholder={RESET_WORD} disabled={running} invalid={!!error}
              onChange={value => { setTyped(value); setError(null) }}
              interceptKeys={['enter', 'escape']}
              onKeyDown={e => {
                if (e.key === 'escape') { e.preventDefault(); close() }
                else if (e.key === 'enter') { e.preventDefault(); start() }
              }}
            />
            {error && <div testId="factory-reset-error" style={{ display: 'flex' }}><Label color={t.red} size={13} lineHeight={18}>{error}</Label></div>}
          </div>
        </Collapse>
        <AlertDialogFooter variant="bare">
          <SwapOnChange active={typing ? 'type' : 'confirm'} kind="state" style={{ gap: 8 }} innerStyle={{ gap: 8 }}>
            {typing
              ? <>
                  <Button size="lg" testId="factory-reset-cancel" disabled={running} onClick={close}>Cancel</Button>
                  <Button size="lg" testId="factory-reset-submit" variant="destructive" disabled={!matches} busy={running} swap onClick={start}>
                    {running && phase ? PHASE_LABEL[phase] : 'Erase and restart'}
                  </Button>
                </>
              : <>
                  <Button size="lg" testId="factory-reset-no" onClick={close}>No</Button>
                  <Button size="lg" testId="factory-reset-yes" variant="destructive" onClick={() => setStep('type')}>Yes</Button>
                </>}
          </SwapOnChange>
        </AlertDialogFooter>
      </div>
    </AlertDialog>
  </>
}

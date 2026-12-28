// "Koko closed unexpectedly": the previous run left a crash file, consumed once at startup (`shell/crash.ts`). This
// dialog only offers; "Report a bug" opens the ordinary report sheet with the already-redacted draft (crash file and
// app log tail attached), and nothing leaves the computer until the person submits from there.
import { useEffect, useState } from 'react'
import type { ProblemReport } from '../../../../packages/koko-client/src/report.ts'
import { Button } from '../kit/Button.tsx'
import { Dialog, useDialogClose, useDialogLeaving } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { CRASH_OFFER_BODY, CRASH_OFFER_TITLE, crashOfferSpoken } from './crashOfferSpoken.ts'
import { showDialog } from './store.ts'

export function CrashOffer({ draft, close }: { draft: ProblemReport; close: () => void }) {
  return (
    <Dialog onClose={close} width={440} testId="crash-offer">
      <CrashSheet draft={draft} close={close} />
    </Dialog>
  )
}

function CrashSheet({ draft, close }: { draft: ProblemReport; close: () => void }) {
  const t = useTheme()
  const exit = useDialogClose()
  const leaving = useDialogLeaving()
  const [answered, setAnswered] = useState(false)
  const dismiss = () => { setAnswered(true); if (exit) exit(); else close() }
  const report = () => { setAnswered(true); if (exit) exit(() => showDialog({ kind: 'report', draft })); else showDialog({ kind: 'report', draft }) }
  // The offer speaks once: the announcer mounts empty, then fills, so the
  // line lands as a change. Answering with either button, or leaving by an
  // outside press, before it fills cancels it: the exit keeps the children
  // mounted, so the timer must not land after the choice. A fresh crash next
  // start mounts and speaks again.
  const [offered, setOffered] = useState(false)
  useEffect(() => {
    if (answered || leaving) return
    const timer = setTimeout(() => setOffered(true), 50)
    return () => clearTimeout(timer)
  }, [answered, leaving])
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 16 }}>
      <div testId="crash-offer-announcer" role="status" aria-live="polite" aria-label={crashOfferSpoken(offered, answered || leaving)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Label color={t.text} size={17} lineHeight={22} weight={600}>{CRASH_OFFER_TITLE}</Label>
      <Label color={t.textSecondary} size={13} lineHeight={19}>{CRASH_OFFER_BODY}</Label>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
        <Button testId="crash-dismiss" variant="secondary" onClick={dismiss}>Not now</Button>
        <Button testId="crash-report" variant="primary" onClick={report}>Report a bug</Button>
      </div>
    </div>
  )
}

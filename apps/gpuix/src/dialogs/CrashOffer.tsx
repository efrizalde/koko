// "Koko closed unexpectedly": the previous run left a crash file, consumed once at startup (`shell/crash.ts`). This
// dialog only offers; "Report a bug" opens the ordinary report sheet with the already-redacted draft (crash file and
// app log tail attached), and nothing leaves the computer until the person submits from there.
import type { ProblemReport } from '../../../../packages/koko-client/src/report.ts'
import { Button } from '../kit/Button.tsx'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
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
  const dismiss = () => (exit ? exit() : close())
  const report = () => (exit ? exit(() => showDialog({ kind: 'report', draft })) : showDialog({ kind: 'report', draft }))
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 16 }}>
      <Label color={t.text} size={17} lineHeight={22} weight={600}>Koko closed unexpectedly</Label>
      <Label color={t.textSecondary} size={13} lineHeight={19}>
        Last time, Koko hit a problem and had to close. A report with the crash details and the end of the app log
        attached would help fix it. You can read exactly what would be sent, with anything personal already removed,
        before deciding.
      </Label>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
        <Button testId="crash-dismiss" variant="secondary" onClick={dismiss}>Not now</Button>
        <Button testId="crash-report" variant="primary" onClick={report}>Report a bug</Button>
      </div>
    </div>
  )
}

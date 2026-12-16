// The Run action on a shell code block (#254): one click sends the block's exact text to the thread's
// terminal. A multi-line block asks first, showing the exact text and where it will run; a single line
// runs on the click. Nothing ever runs without the click.
import { memo, useState } from 'react'
import { isMultiLineCommand } from '../../../../packages/koko-client/src/shellCode.ts'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { osLabels } from '../platform/os.ts'
import { machineNameOf } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { machineOfThreadId } from '../state.ts'
import { useTheme } from '../ui.tsx'
import { T } from './glyphs.ts'
import { cachedCodeTheme, CODE } from './kit.tsx'
import { runInTerminal } from './runInTerminal.ts'
import { useTranscriptRowLease } from './Window.tsx'

export const RunCodeAction = memo(function RunCodeAction({ text, language, threadId }: { text: string; language?: string; threadId: string }) {
  const t = useTheme()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  // The row stays mounted while the dialog is open or the run is in flight.
  useTranscriptRowLease(confirming || busy)
  const run = () => {
    if (busy) return
    setBusy(true)
    void runInTerminal(threadId, text)
      .catch((error) => toastProblem(error, { action: 'run the command in a terminal', retry: run }))
      .finally(() => setBusy(false))
  }
  const machine = machineNameOf(machineOfThreadId(threadId)) ?? osLabels().thisComputerInline
  return <>
    <IconButton
      testId="code-run"
      label="Run in terminal"
      icon={T.terminal}
      glyph={13}
      size="sm"
      disabled={busy}
      onClick={() => { if (isMultiLineCommand(text)) setConfirming(true); else run() }}
    />
    <AlertDialog open={confirming} onOpenChange={setConfirming} width={512} testId="code-run-confirm">
      <AlertDialogHeader>
        <AlertDialogTitle>Run in terminal?</AlertDialogTitle>
        <AlertDialogDescription>{`Runs on ${machine}, in this thread's folder, exactly as written:`}</AlertDialogDescription>
      </AlertDialogHeader>
      <div style={{ paddingLeft: 16, paddingRight: 16, maxHeight: 280, overflowY: 'scroll', display: 'flex', flexDirection: 'column' }}>
        <div style={{ backgroundColor: t.codeSurface, borderRadius: CODE.radius, padding: 9.6, overflow: 'hidden' }}>
          <code softWrap={false} code={text.replace(/\n$/, '')} language={language} theme={cachedCodeTheme(t, language)} style={{ minWidth: 0, userSelect: 'text' }} />
        </div>
      </div>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="code-run-cancel">Cancel</AlertDialogClose>
        <AlertDialogClose variant="primary" testId="code-run-confirm-run" onClick={run}>Run</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>
  </>
})

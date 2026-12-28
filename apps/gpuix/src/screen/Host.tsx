// This computer being asked for its screen. The question is only ever answered here, by someone at this computer: once,
// always for that device, or no. While a device is connected the notice with Stop is on the screen itself, outside Koko.
import { useEffect, useState } from 'react'
import { screenAsk } from '../../../../packages/koko-client/src/screenLive.ts'
import { Button } from '../kit/Button.tsx'
import { notifications } from '../native/notifications.ts'
import { Dialog } from '../nav/overlay.tsx'
import { osLabels } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { useApp } from '../state.ts'
import { isWindowFocused } from '../shell/window.ts'
import { Label, useTheme } from '../ui.tsx'
import { answerScreen, followScreenHost, useScreenHost } from './store.ts'
import type { ScreenAnswer } from '../../../../packages/koko-client/src/types.ts'

/** The computer refuses an answer sooner than this, so a click meant for something else is not one. */
export const ANSWER_FLOOR_MS = 800
const NOTICE = 'koko-remote-control'

/** Mount once, over the app. */
export function ScreenHost() {
  const connected = useApp((s) => s.status === 'open')
  useEffect(() => connected ? followScreenHost() : undefined, [connected])
  const session = useScreenHost().status?.session
  const asking = connected && session?.state === 'asking' && !session.yours ? session : null
  useEffect(() => {
    if (!asking) return
    if (!isWindowFocused()) {
      const { title } = screenAsk(asking.name, asking.control, osLabels().thisComputerInline)
      void notifications.requestPermission().then((status) => status === 'granted'
        ? notifications.post({ id: `${NOTICE}:${asking.id}`, title, body: 'Open Koko to answer. The question closes after a minute.', group: NOTICE }) : false).catch(() => {})
    }
    return () => { void notifications.dismiss(NOTICE) }
  }, [asking?.id])
  return asking ? <Question key={asking.id} id={asking.id} name={asking.name} control={asking.control} /> : null
}

function Question({ id, name, control }: { id: string; name: string; control: boolean }) {
  const t = useTheme()
  const copy = screenAsk(name, control, osLabels().thisComputerInline)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState<ScreenAnswer | null>(null)
  useEffect(() => { const timer = setTimeout(() => setReady(true), ANSWER_FLOOR_MS); return () => clearTimeout(timer) }, [])
  const answer = (choice: ScreenAnswer) => {
    setBusy(choice)
    void answerScreen(id, choice).catch((error) => toastProblem(error, { action: `answer ${name}` })).finally(() => setBusy(null))
  }
  const disabled = !ready || busy !== null
  // Only a button answers: Escape or a press beside the card could be meant for what was here before it.
  return <Dialog testId="screen-question" width={440} canClose={() => false} onClose={() => {}}>
    <div role="alertdialog" aria-label={`${copy.title}. ${copy.body}`} style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 4 }}>
      <Label color={t.text} size={18} lineHeight={24} weight={600}>{copy.title}</Label>
      <Label color={t.textSecondary} size={14} lineHeight={21}>{copy.body}</Label>
      <Label color={t.textSecondary} size={14} lineHeight={21}>Only allow a device you know, and only if you expected this.</Label>
    </div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 20 }}>
      <Button testId="screen-always" variant="ghost" disabled={disabled} busy={busy === 'always'} onClick={() => answer('always')} style={{ marginLeft: -8 }}>Always allow</Button>
      <div style={{ flexGrow: 1 }} />
      <Button testId="screen-deny" disabled={disabled} busy={busy === 'deny'} onClick={() => answer('deny')}>Don't allow</Button>
      <Button testId="screen-once" variant="primary" disabled={disabled} busy={busy === 'once'} onClick={() => answer('once')}>Allow once</Button>
    </div>
  </Dialog>
}

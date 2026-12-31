// A page a command in the agent's session tried to open (`browser_open_requested`). A quiet row under the turn: "fedora wants to
// open `dash.cloudflare.com`", Dismiss and Open, the whole address behind Show details. Every client shows it; the page opens only
// in the browser of the one where someone presses Open (`pageOpen.ts`). A settled row keeps one muted line.
import { useState } from 'react'
import type { BrowserOpenRequest, BrowserOpenResolution, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { pageCallbackWhy, pageRowDone, pageRowTitle } from '../../../../packages/koko-client/src/browserOpen.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { osLabels } from '../platform/os.ts'
import { machineNameOf } from '../problems/describe.ts'
import { callThread, localClient, machineOfThreadId, threadClient } from '../state.ts'
import { CallbackAddress } from '../requests/Login.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { CodeText } from '../requests/summoned.tsx'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { T } from './glyphs.ts'
import { dismissPage, openPage, thisComputerName, type PageFallback } from './pageOpen.ts'

export function PageRow({ threadId, request, resolution }: { threadId: ThreadId; request: BrowserOpenRequest; resolution: BrowserOpenResolution | null }) {
  const t = useTheme()
  const [details, setDetails] = useState(false)
  const [busy, setBusy] = useState<'' | 'open' | 'dismiss'>('')
  const [error, setError] = useState('')
  const [fallback, setFallback] = useState<PageFallback>(null)
  const machineId = machineOfThreadId(threadId)
  const remote = machineId ? (request.machine_name || machineNameOf(machineId) || 'The other machine') : null
  const deps = () => {
    let theirs: ReturnType<typeof threadClient> = null
    try { theirs = threadClient(threadId) } catch { theirs = null }
    return { own: localClient(), theirs, machineId, here: thisComputerName(localClient()?.info?.hostname) }
  }
  const run = async (action: 'open' | 'dismiss') => {
    if (busy) return
    setBusy(action); setError('')
    try {
      if (action === 'open') setFallback(await openPage(threadId, request, deps()))
      else await dismissPage(threadId, request.id, deps())
    } catch (e) { setError(problemSentence(e, { action: action === 'open' ? 'open the page' : 'dismiss the page' })) } finally { setBusy('') }
  }
  const settled = !!resolution
  const line = resolution ? pageRowDone(request, resolution) : pageRowTitle(request, remote)
  return (
    <div testId={`page-row:${request.id}`} role="status" style={{ display: 'flex', flexDirection: 'column', marginTop: 8, marginBottom: 8, minWidth: 0, ...(!settled || details ? { padding: 10, borderRadius: 12, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.codeSurface } : {}) }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28, minWidth: 0 }}>
        <Icon source={settled && resolution?.outcome === 'opened' ? T.check : T.globe} size={14} color={settled ? t.textTertiary : t.textSecondary} />
        <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <CodeText text={line} size={13} lineHeight={19} color={settled ? t.textTertiary : t.textSecondary} />
        </div>
        <Button testId="page-row-details" variant="ghost" size="sm" onClick={() => setDetails(!details)}>{details ? 'Hide details' : 'Show details'}</Button>
        {!settled && <Button testId="page-row-dismiss" variant="ghost" size="sm" disabled={!!busy} onClick={() => void run('dismiss')}>Dismiss</Button>}
        {!settled && <Button testId="page-row-open" variant="primary" size="sm" busy={busy === 'open'} disabled={!!busy} onClick={() => void run('open')}>Open</Button>}
      </div>
      {details && (
        <div testId="page-row-url" style={{ display: 'flex', marginTop: 8, borderTopWidth: 1, borderColor: t.borderLight, paddingLeft: 22, paddingTop: 8, minWidth: 0 }}>
          <Label color={t.textSecondary} size={12} lineHeight={17} font={FONT_MONO} style={{ flexShrink: 1, minWidth: 0, overflowWrap: 'anywhere', userSelect: 'text' } as never}>{request.url}</Label>
        </div>
      )}
      {error && <div style={{ display: 'flex', paddingLeft: 22 }}><Label color={t.warning} size={12} lineHeight={17}>{error}</Label></div>}
      {fallback && request.callback && remote && (
        <div testId="page-row-callback" style={{ display: 'flex', flexDirection: 'column', paddingLeft: 22, minWidth: 0 }}>
          <CodeText text={pageCallbackWhy(request.callback.port, osLabels().thisComputerInline, remote, fallback === 'busy')} />
          <CallbackAddress port={request.callback.port} act={async (_action, address) => {
            await callThread(threadId, 'threads.browser.callback', { thread_id: threadId, request_id: request.id, address: address ?? '' })
            setFallback(null)
          }} />
        </div>
      )}
    </div>
  )
}

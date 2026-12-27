// The agent's browser in the corner of its chat while it works: the page, the step in hand, and a way into the dock.
import { useEffect, useState } from 'react'
import { browserStatusLine } from '../../../../packages/koko-client/src/browserLive.ts'
import { shortAddress, usedBrowser } from '../../../../packages/koko-client/src/browserTools.ts'
import { useDock } from '../dock/store.ts'
import { Floating } from '../live/Floating.tsx'
import { Caption, LIVE_CARD, LiveControls, Scrim } from '../live/ComputerLiveView.tsx'
import { useApp } from '../state.ts'
import { Label } from '../ui.tsx'
import { openAgentBrowser, useAgentBrowser, useBrowserSetting, useFollowBrowser } from './store.ts'
import { activeTab, BrowserPage } from './View.tsx'

const WIDTH = 320, TALLEST = 360
/** How long the view stays after the agent is done. */
const LINGER_MS = 12_000

export function BrowserCornerView() {
  const threadId = useApp(s => s.selectedId)
  const machineId = useApp(s => s.selectedMachineId)
  const thread = useApp(s => s.open.thread)
  useBrowserSetting(threadId, machineId)
  const { enabled } = useAgentBrowser(threadId, machineId)
  if (!enabled || !threadId || thread?.id !== threadId) return null
  return <Corner key={threadId} threadId={threadId} machineId={machineId} running={thread.status === 'running' || thread.status === 'awaiting-approval'} />
}

function Corner({ threadId, machineId, running }: { threadId: string; machineId?: string; running: boolean }) {
  const dock = useDock(threadId)
  const { view } = useAgentBrowser(threadId, machineId)
  // A call from another machine leaves its steps in the chat it came from.
  const used = useApp(s => !!s.open.thread?.inbound || usedBrowser(s.open.blocks))
  const inDock = dock.open && dock.tab === 'agent-browser'
  const [dismissed, setDismissed] = useState(false)
  const [lingering, setLingering] = useState(running)
  const [leaving, setLeaving] = useState(false)
  // The revealed controls take the pointer from the card, so the card's own enter and leave would flicker under it.
  const [overBody, setOverBody] = useState(false), [overControls, setOverControls] = useState(false)
  useEffect(() => {
    if (running) { setDismissed(false); setLingering(true); setLeaving(false); return }
    const timer = setTimeout(() => setLeaving(true), LINGER_MS)
    return () => clearTimeout(timer)
  }, [running])
  const wanted = (running || lingering || view?.driver === 'user') && !dismissed && !inDock
  // An agent that reached for the browser is looked at before it opens a page: that is how the first page shows up.
  const shown = wanted && !!view && view.tabs.length > 0
  if (!wanted) return null
  if (!shown) return <Watch threadId={threadId} machineId={machineId} on={running && used} />
  const page = Math.min(WIDTH, TALLEST * view.width / Math.max(1, view.height))
  const width = Math.max(208, page), height = Math.min(TALLEST, width * view.height / Math.max(1, view.width))
  const tab = activeTab(view)
  return <Floating storageKey="koko.browserLiveView.corner" testId="browser-live" width={width} height={height} overlayDrag leaving={leaving}
    onLeft={() => { setDismissed(true); setLeaving(false) }} cardStyle={LIVE_CARD} insetEnd={dock.open ? Math.min(dock.width, 538) : 0}>
    <div testId="browser-live-open" role="button" aria-label="Show the browser in the panel" tabIndex={0} onClick={() => openAgentBrowser(threadId)}
      onKeyDown={event => { if (event.key === 'enter' || event.key === 'space') openAgentBrowser(threadId) }}
      onMouseEnter={() => setOverBody(true)} onMouseLeave={() => setOverBody(false)} style={{ position: 'relative', flexGrow: 1, minHeight: 0, cursor: 'pointer' }}>
      <BrowserPage threadId={threadId} machineId={machineId} view={view} width={width} height={height} live radius={16} testId="browser-live-page" />
      <Scrim height={48} />
      <div style={{ position: 'absolute', left: 10, right: 10, bottom: 8, display: 'flex', flexDirection: 'column', gap: 0, pointerEvents: 'none' }}>
        <Label color="rgba(255,255,255,0.72)" size={10} lineHeight={13} weight={500} truncate>{tab ? shortAddress(tab.url) || tab.title : ''}</Label>
        <Caption size={11} action={browserStatusLine(view, running)} live={running && !view.stopped && view.driver === 'agent'} />
      </div>
      <LiveControls hovered={overBody || overControls} expanded={false} onEnter={() => setOverControls(true)} onLeave={() => setOverControls(false)} onToggle={() => openAgentBrowser(threadId)} onClose={() => setLeaving(true)} />
    </div>
  </Floating>
}

function Watch({ threadId, machineId, on }: { threadId: string; machineId?: string; on: boolean }) {
  useFollowBrowser(threadId, machineId, on, 720)
  return null
}

// The agent's browser in the corner of its chat while it works: the page, the step in hand, and a way into the dock.
import { useEffect, useState } from 'react'
import { browserStatusLine } from '../../../../packages/koko-client/src/browserLive.ts'
import { shortAddress, usedBrowser } from '../../../../packages/koko-client/src/browserTools.ts'
import { useDock } from '../dock/store.ts'
import { Spinner } from '../kit/Spinner.tsx'
import { Floating } from '../live/Floating.tsx'
import { Caption, LIVE_CARD, LiveControls, Scrim } from '../live/ComputerLiveView.tsx'
import { useGroupsUi } from '../pals/groups.ts'
import { useApp } from '../state.ts'
import { Label } from '../ui.tsx'
import { openAgentBrowser, useAgentBrowser, useBrowserSetting, useBrowsing, useFollowBrowser } from './store.ts'
import { activeTab, BrowserPage } from './View.tsx'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'

const WIDTH = 320, TALLEST = 360
/** How long the view stays after the agent is done. */
const LINGER_MS = 12_000

export function BrowserCornerView() {
  const threadId = useApp(s => s.selectedId)
  const machineId = useApp(s => s.selectedMachineId)
  const thread = useApp(s => s.open.thread)
  // A group chat covers the chat that was open before it.
  const covered = useGroupsUi(s => !!s.open)
  useBrowserSetting(threadId, machineId)
  const { enabled } = useAgentBrowser(threadId, machineId)
  if (!enabled || covered || !threadId || thread?.id !== threadId) return null
  return <Corner key={threadId} threadId={threadId} machineId={machineId} running={thread.status === 'running' || thread.status === 'awaiting-approval'} />
}

/** The browser of the Pal that answers in a group chat right now. Each Pal has its own, in the conversation `threads` names;
 *  the group's page has no panel for it, so a click opens that conversation. */
export function GroupBrowserCorner({ threads, dockKey, onOpen }: { threads: readonly ThreadId[]; dockKey: string; onOpen: (threadId: ThreadId) => void }) {
  const browsing = useBrowsing(threads)
  // The page stays for a moment after its Pal is done, as in a chat.
  const [last, setLast] = useState<ThreadId | null>(null)
  useEffect(() => { if (browsing) setLast(browsing) }, [browsing])
  const shown = browsing ?? last
  return <>
    {threads.map(id => <LaneWatch key={id} threadId={id} on={id !== shown} />)}
    {shown && <Corner key={shown} threadId={shown} running={threads.includes(shown)} group={{ dockKey, onOpen }} />}
  </>
}

/** Learn whether a Pal opens a page, without its picture. */
function LaneWatch({ threadId, on }: { threadId: ThreadId; on: boolean }) {
  useBrowserSetting(threadId)
  const { enabled } = useAgentBrowser(threadId)
  useFollowBrowser(threadId, undefined, on && enabled, 0)
  return null
}

function Corner({ threadId, machineId, running, group }: { threadId: string; machineId?: string; running: boolean; group?: { dockKey: string; onOpen: (threadId: ThreadId) => void } }) {
  const dock = useDock(group?.dockKey ?? threadId)
  const { view } = useAgentBrowser(threadId, machineId)
  // A call from another machine leaves its steps in the chat it came from.
  const used = useApp(s => !!group || !!s.open.thread?.inbound || usedBrowser(s.open.blocks))
  const inDock = !group && dock.open && dock.tab === 'agent-browser'
  const open = () => { openAgentBrowser(threadId); group?.onOpen(threadId) }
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
    <div testId="browser-live-open" role="button" aria-label="Show the browser in the panel" tabIndex={0} onClick={open}
      onKeyDown={event => { if (event.key === 'enter' || event.key === 'space') open() }}
      onMouseEnter={() => setOverBody(true)} onMouseLeave={() => setOverBody(false)} style={{ position: 'relative', flexGrow: 1, minHeight: 0, cursor: 'pointer' }}>
      <BrowserPage threadId={threadId} machineId={machineId} view={view} width={width} height={height} live radius={16} testId="browser-live-page" />
      <Scrim height={36} />
      {/* One line in the darkest part of the scrim: it stays readable over a white page and hides the least of it. */}
      <div style={{ position: 'absolute', left: 12, right: 12, bottom: 7, display: 'flex', alignItems: 'center', gap: 10, pointerEvents: 'none' }}>
        {(tab?.loading || (view.busy && view.driver === 'agent' && !view.stopped && !view.hand_over)) && <Spinner testId="browser-live-loading" size={14} color="#ffffff" />}
        <div style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: 'hidden' }}><Caption size={11} action={browserStatusLine(view, running)} live={running && !view.stopped && view.driver === 'agent'} /></div>
        {tab && <Label color="rgba(255,255,255,0.86)" size={10} lineHeight={15} weight={500} truncate style={{ flexShrink: 0, maxWidth: '45%' }}>{shortAddress(tab.url).split('/')[0] || tab.title}</Label>}
      </div>
      <LiveControls hovered={overBody || overControls} expanded={false} onEnter={() => setOverControls(true)} onLeave={() => setOverControls(false)} onToggle={open} onClose={() => setLeaving(true)} />
    </div>
  </Floating>
}

function Watch({ threadId, machineId, on }: { threadId: string; machineId?: string; on: boolean }) {
  useFollowBrowser(threadId, machineId, on, 720)
  return null
}

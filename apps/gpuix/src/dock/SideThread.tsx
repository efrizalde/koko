import { useEffect, useMemo, useRef, useState } from 'react'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { ThreadPage } from '../ThreadPage.tsx'
import { quotePreview } from '../composer/quotes.ts'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { machineHub } from '../machines/index.ts'
import { N } from '../nav/glyphs.ts'
import { registerSideConversation } from './sideNavigation.ts'
import { discardSideChat, isUnusedSideChat, registerSideChatClose } from './sideDiscard.ts'
import { getNav } from '../nav/store.ts'
import { archiveThread } from '../nav/actions.ts'
import { openThreadInMain } from '../nav/history.ts'
import { clearAutomaticUnread, clearThreadUnread } from '../nav/manualUnread.ts'
import { useNav } from '../nav/store.ts'
import { toast } from '../shell/toasts.tsx'
import { getGroup, groupsOfThread, useFocusedPane, useGroup } from '../split/store.ts'
import { callThread, closePaneState, createPane, getPane, PaneProvider, selectPaneThread, useApp, useThreadLive } from '../state.ts'
import { CHAT } from '../tabs/model.ts'
import { registerHostedPane, selectTab } from '../tabs/open.ts'
import { T } from '../transcript/glyphs.ts'
import { attachSideSelection, cancelSideSelection, finishSelectedSideChat, getSideSelection, sidePaneId, useSideSelection, type SideSelection } from '../transcript/sideChatSelection.ts'
import { useTheme } from '../ui.tsx'
import { LoadingLines } from './loading.tsx'
import { ErrorLine } from './parts.tsx'
import { addSideContext, canShareSideContext } from './shareContext.ts'
import { chooseTab, closeTab, finishSideChat, openSideThread } from './store.ts'
import { A } from '../motion/actionGlyphs.ts'

export function StartSideChat({ thread }: { thread: Thread }) {
  const pending = useSideSelection()
  const host = useFocusedPane()
  const machine = useApp(s => s.selectedMachineId)
  const request = pending?.host === host && pending.ownerId === thread.id && pending.machineId === machine && !pending.targetId ? pending : null
  return <SideChatLauncher key={request?.quote.id ?? thread.id} thread={thread} request={request} />
}

export function useSideChatLauncher(thread: Thread, machine?: string, onStarted?: (targetId: string) => void, request?: SideSelection | null) {
  const ownerMachine = machine ?? machineHub().localMachineId
  const live = useThreadLive(thread.id, ownerMachine)
  const settled = useApp(s => s.open.loaded && (s.open.nextBeforeSeq != null || s.open.blocks.some(b => b.kind === 'turn_end')))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const operation = useRef<string | null>(null)
  const starting = useRef(false)
  useEffect(() => () => { starting.current = false }, [])
  const reason = thread.subagent || thread.inbound || thread.moved || thread.status === 'archived' ? 'Start a side chat from an active conversation.'
    : !live ? 'Reconnect to this machine to start a side chat.'
    : !settled ? 'Wait for the first reply to finish before starting a side chat.' : null
  async function start() {
    if (starting.current || reason || (request && getSideSelection() !== request)) return
    starting.current = true
    setBusy(true)
    setError(null)
    try {
      const result = await callThread(thread.id, 'threads.fork', {
        thread_id: thread.id, environment: 'local', side_chat: true, title: `Side chat · ${thread.title}`,
        // Read-only by default (#51): a side chat asks before editing or
        // running anything, whatever mode the parent runs in. Promoting it
        // (or raising the mode in its composer) is the explicit opt-in.
        permission_mode: 'supervised',
        operation_id: operation.current ??= request?.quote.id ?? crypto.randomUUID(),
      }, ownerMachine)
      if (request) finishSelectedSideChat(request, result.thread)
      else if (onStarted) {
        if (starting.current) onStarted(result.thread.id)
      } else {
        const active = getSideSelection()
        if (active?.ownerId !== thread.id || active.machineId !== machine) finishSideChat(thread.id, result.thread.id, machine)
      }
      operation.current = null
    } catch (e) {
      setError(e)
    } finally {
      starting.current = false
      setBusy(false)
    }
  }
  return { reason, busy, error, start, operation }
}

function SideChatLauncher({ thread, request }: { thread: Thread; request: SideSelection | null }) {
  const machine = useApp(s => s.selectedMachineId)
  const { reason, busy, error, start, operation } = useSideChatLauncher(thread, machine, undefined, request)
  useEffect(() => {
    if (request && !operation.current) void start()
  }, [request])
  return <Empty style={{ padding: 24 }}>
    <EmptyHeader>
      <EmptyMedia variant="icon" icon={T.chatBubble} />
      <EmptyTitle>{request ? 'Side chat from selection' : 'New side chat'}</EmptyTitle>
      {request && <EmptyDescription>{`Unsent quote: ${quotePreview(request.quote.text)}`}</EmptyDescription>}
      <EmptyDescription>{reason ?? 'Start with the conversation through the last finished turn. It asks before editing or running anything until you promote it. New messages stay separate unless you share them.'}</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      <Button testId="dock-start-side" variant="primary" busy={busy} disabled={!!reason} onClick={() => void start()}>{request && error ? 'Try again' : 'Start side chat'}</Button>
      {request && <Button testId="dock-cancel-side-selection" variant="ghost" onClick={() => cancelSideSelection(request)}>Cancel</Button>}
      <ErrorLine error={error} action="start a side chat" />
    </EmptyContent>
  </Empty>
}

export function SideThread({ ownerId, targetId }: { ownerId: string; targetId: string }) {
  const host = useFocusedPane()
  const machine = useApp(s => s.selectedMachineId)
  const connected = useApp(s => s.status === 'open')
  const ownerMachine = machine ?? machineHub().localMachineId
  const live = useThreadLive(ownerId, ownerMachine)
  const pane = sidePaneId(host, ownerId, targetId)
  const [ready, setReady] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!connected) return
    let current = true
    createPane(pane)
    const stop = registerHostedPane(pane, host)
    setError(null)
    void selectPaneThread(pane, targetId, false, ownerMachine).then(() => {
      if (!current) return
      if (getPane(pane)?.open.thread?.id !== targetId) {
        setError(new Error('The side chat did not load. Reconnect and try again.'))
        return
      }
      setReady(pane)
    }, e => { if (current) setError(e) })
    return () => { current = false; stop(); closePaneState(pane) }
  }, [host, pane, targetId, ownerMachine, connected, live, retry])
  if (error) return <ErrorLine error={error} action="open this conversation" retry={() => setRetry(n => n + 1)} />
  if (!connected || ready !== pane) return <LoadingLines />
  return <PaneProvider id={pane} compact>
    <SideConversation ownerId={ownerId} targetId={targetId} host={host} pane={pane} machine={machine} />
  </PaneProvider>
}

export function mainChatPane(ownerId: string, host: string, machine?: string) {
  const hasChat = (id: string) => {
    const pane = getPane(id)
    return pane?.selectedId === ownerId && pane.machineId === machine && getGroup(id).tabs.some(tab => tab.kind === CHAT)
  }
  return hasChat(host) ? host : groupsOfThread(ownerId).find(hasChat)
}

function SideConversation({ ownerId, targetId, host, pane, machine }: { ownerId: string; targetId: string; host: string; pane: string; machine?: string }) {
  const t = useTheme()
  const group = useGroup(host)
  const snapshot = useApp(s => s.open)
  const side = snapshot.thread
  const visible = snapshot.loaded && side?.id === targetId
  const unread = useNav(s => s.automaticUnread[targetId])
  useEffect(() => {
    if (visible) clearThreadUnread(targetId)
  }, [visible, targetId])
  // A reply can finish while the main chat still has focus.
  useEffect(() => {
    if (visible && unread) clearAutomaticUnread(targetId)
  }, [visible, unread, targetId])
  useEffect(() => {
    if (side?.id === targetId) return registerSideConversation(pane)
  }, [pane, side?.id, targetId])
  const available = useMemo(() => canShareSideContext(ownerId, snapshot), [ownerId, snapshot])
  const [sharing, setSharing] = useState(false)
  const [promoting, setPromoting] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const ownSideChat = side?.forked_from?.thread_id === ownerId
  const working = side?.status === 'running' || side?.status === 'awaiting-approval'
  const parentMode = useApp(s => s.threads.find(thread => thread.id === ownerId && (thread.machineId ?? undefined) === machine)?.permission_mode)
  // Promotion (#51): the side conversation becomes a normal thread in the
  // main pane, carrying the parent's permission mode instead of the
  // read-only supervised default it started with. The daemon clears the
  // side chat marker, so it leaves the Side chats list and joins the
  // sidebar like any other thread.
  async function promote() {
    if (promoting) return
    setPromoting(true)
    try {
      await callThread(targetId, 'threads.update', {
        thread_id: targetId, promote_side_chat: true,
        ...(parentMode && side && parentMode !== side.permission_mode ? { permission_mode: parentMode } : {}),
      }, machine)
      openThreadInMain(targetId, machine)
      closeTab(ownerId, `side:${targetId}`, machine)
    } catch {
      toast.error('Could not promote this side chat.')
      setPromoting(false)
    }
  }
  // Discard (#51): the disposable lane ends. Archiving takes it out of the
  // side chats list without touching the main thread, and Undo brings it
  // back into this pane. A running turn keeps Discard off, like Add to main.
  async function discard() {
    if (discarding || promoting || working) return
    setDiscarding(true)
    try {
      const done = await discardSideChat(
        () => archiveThread(targetId, { title: 'Side chat discarded', onUndo: () => openSideThread(ownerId, targetId, machine) }),
        () => closeTab(ownerId, `side:${targetId}`, machine),
      )
      if (!done) setDiscarding(false)
    } catch {
      toast.error('Could not discard this side chat.')
      setDiscarding(false)
    }
  }
  const pending = useSideSelection()
  const request = pending?.host === host && pending.ownerId === ownerId && pending.targetId === targetId && pending.machineId === machine ? pending : null
  // Closing this tab discards the chat while it is still unused, so an
  // opened and abandoned side chat does not stay in the list empty (#51).
  // A used chat, a draft, a pending quote, or work in flight keeps the
  // plain tab close and stays listed. While a discard is landing the
  // handler steps aside so its own close goes through; a refused archive
  // re-registers through the discarding change below.
  const closeState = useRef({ snapshot, side, working, promoting, discarding, request })
  closeState.current = { snapshot, side, working, promoting, discarding, request }
  const discardRef = useRef(discard)
  discardRef.current = discard
  useEffect(() => registerSideChatClose(ownerId, targetId, machine, () => {
    const state = closeState.current
    if (!ownSideChat || state.request || state.working || state.promoting || state.discarding) return false
    if (state.side?.status === 'archived' || getNav().composerDrafts[`thread:${targetId}`]) return false
    if (!isUnusedSideChat(state.snapshot, ownerId, state.side?.forked_from?.turn_id)) return false
    void discardRef.current()
    return true
  }), [ownerId, targetId, machine, ownSideChat, discarding])
  const [missed, setMissed] = useState('')
  useEffect(() => {
    if (request && snapshot.loaded && side && !attachSideSelection(request, pane)) setMissed(request.quote.id)
  }, [request, pane, snapshot.loaded, side?.id])
  useEffect(() => {
    if (!sharing || group.active !== CHAT) return
    setSharing(false)
    if (!addSideContext(ownerId, targetId, host, pane)) toast.error('Open the main composer to add this excerpt.')
  }, [sharing, group.active, host, pane, ownerId, targetId])
  return <>
    <div testId="dock-side-actions" style={{ display: 'flex', alignItems: 'center', height: 38, flexShrink: 0, gap: 4, paddingLeft: 8, paddingRight: 8, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
      <Button size="sm" variant="ghost" icon={A.lineage} motion="lineage" onClick={() => chooseTab(ownerId, 'agents')} testId="dock-side-lineage">Lineage</Button>
      <div style={{ flexGrow: 1 }} />
      {ownSideChat && <Button size="sm" testId="dock-side-share" disabled={!available} onClick={() => {
        const main = mainChatPane(ownerId, host, machine)
        if (!main) return toast.error('Open the main chat before adding this excerpt.')
        if (main !== host) {
          if (!addSideContext(ownerId, targetId, main, pane)) return toast.error('Open the main composer to add this excerpt.')
          selectTab(main, CHAT)
          return
        }
        selectTab(host, CHAT)
        setSharing(true)
      }}>Add to main</Button>}
      {ownSideChat
        ? <Button size="sm" variant="ghost" danger label="Discard side chat" testId="dock-side-discard" busy={discarding} disabled={working || promoting} onClick={() => void discard()}>Discard</Button>
        : <Button size="sm" variant="ghost" testId="dock-side-main" onClick={() => openThreadInMain(targetId, machine)}>Open in main</Button>}
      {ownSideChat && <Button size="sm" variant="ghost" testId="dock-side-promote" busy={promoting} disabled={discarding} onClick={() => void promote()}>Promote</Button>}
    </div>
    {request && missed === request.quote.id && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4, padding: 6 }}>
      <Button size="sm" testId="dock-retry-side-quote" onClick={() => attachSideSelection(request, pane)}>Retry adding quote</Button>
      <Button size="sm" variant="ghost" onClick={() => cancelSideSelection(request)}>Discard quote</Button>
    </div>}
    <div testId="dock-side-conversation" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, position: 'relative' }}>
      {side ? <ThreadPage selectedId={targetId} onOpenMain={ownSideChat ? () => {
        const main = mainChatPane(ownerId, host, machine)
        if (main) selectTab(main, CHAT)
        else openThreadInMain(ownerId, machine)
      } : undefined} /> : <LoadingLines />}
    </div>
  </>
}

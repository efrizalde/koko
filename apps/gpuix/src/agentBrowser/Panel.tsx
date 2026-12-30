// The agent's browser in the dock: its tabs, its address and the page. Everyone can watch; the page takes the user's own
// mouse and keys once they take control, and the agent waits until they hand it back.
import type { PublicInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import type { BrowserCommand, BrowserView, Thread } from '../../../../packages/koko-client/src/types.ts'
import { browserOpen, browserStatusLine } from '../../../../packages/koko-client/src/browserLive.ts'
import { shortAddress } from '../../../../packages/koko-client/src/browserTools.ts'
import { DockEmpty } from '../dock/parts.tsx'
import { Icon, ICONS } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Tabs } from '../kit/Tabs.tsx'
import { actionParts } from '../live/action.ts'
import { A } from '../motion/actionGlyphs.ts'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { ReloadButton } from '../preview/Chrome.tsx'
import { openUrl } from '../pulls/PrStates.tsx'
import { copyText } from '../transcript/store.ts'
import { Shimmer } from '../transcript/motion.tsx'
import { Label, useTheme } from '../ui.tsx'
import { browserCommand, useAgentBrowser, useFollowBrowser } from './store.ts'
import { activeTab, BrowserPage, useBoxSize } from './View.tsx'

export function AgentBrowserPanel({ thread, machineId }: { thread: Thread; machineId?: string }) {
  const { view } = useAgentBrowser(thread.id, machineId)
  const working = thread.status === 'running' || thread.status === 'awaiting-approval'
  // With no page there is nothing to size, so the feed is followed here until one shows up.
  const empty = !browserOpen(view)
  useFollowBrowser(thread.id, machineId, empty, 720)
  if (!view || empty) return <DockEmpty icon={N.agentBrowser} title="No page open" body="When the agent opens a page in this chat, it shows here." />
  return <Browser threadId={thread.id} machineId={machineId} view={view} working={working} />
}

function Browser({ threadId, machineId, view, working }: { threadId: string; machineId?: string; view: BrowserView; working: boolean }) {
  const t = useTheme()
  const driving = view.driver === 'user'
  const run = (command: BrowserCommand) => browserCommand(threadId, machineId, command)
  const box = useBoxSize('agent-browser')
  // The page keeps its own shape, so a tall panel cannot fill with it.
  // Size the stage to the page and keep page and status together as one group, spare height split around them.
  const grouped = view.tabs.length > 0 && !view.problem
  const tabsBar = driving || view.tabs.length > 1 ? 32 : 0
  const stageHeight = box && grouped ? Math.max(0, Math.min(box.width * view.height / Math.max(1, view.width), box.height - 40 - tabsBar - 30)) : undefined
  return <div testId="agent-browser" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, backgroundColor: t.surface }}>
    <Bar view={view} driving={driving} working={working} run={run} />
    {(driving || view.tabs.length > 1) && <div style={{ display: 'flex', alignItems: 'center', gap: 4, height: 32, flexShrink: 0, paddingLeft: 8, paddingRight: 6, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
      <Tabs testId="agent-browser-tabs" size="sm" markSingle minWidth={0} active={view.active == null ? null : String(view.active)}
        items={view.tabs.map(item => ({ key: String(item.id), label: item.title || shortAddress(item.url) || 'New tab', tooltip: item.url, testId: `agent-browser-tab-${item.id}`, pinned: !driving, disabled: !driving && item.id !== view.active }))}
        onSelect={key => { if (driving && key !== String(view.active)) void run({ type: 'tab', id: Number(key) }) }}
        onClose={key => void run({ type: 'close_tab', id: Number(key) })} />
      {driving && <IconButton testId="agent-browser-new-tab" icon={N.plus} motion="addItem" size="sm" label="New tab" onClick={() => void run({ type: 'new_tab' })} />}
    </div>}
    {grouped && <div style={{ flexGrow: 1, minHeight: 0 }} />}
    <div testId="agent-browser-stage" style={{ position: 'relative', ...(grouped ? { height: stageHeight, flexShrink: 0 } : { flexGrow: 1 }), minHeight: 0, overflow: 'hidden', backgroundColor: t.surface }}>
      {view.tabs.length === 0 && <EmptyPage threadId={threadId} machineId={machineId} />}
      {box && grouped && <BrowserPage threadId={threadId} machineId={machineId} view={view} width={box.width} height={stageHeight ?? box.height} live driving={driving} testId="agent-browser-page" />}
      {view.problem && <NoPage threadId={threadId} machineId={machineId} problem={view.problem} />}
      {view.dialog && <PageDialog key={view.dialog.message} dialog={view.dialog} canAnswer={driving} answer={(accept, text) => void run({ type: 'dialog', accept, text })} />}
    </div>
    <Status view={view} working={working} />
    {grouped && <div style={{ flexGrow: 1, minHeight: 0 }} />}
  </div>
}

function Bar({ view, driving, working, run }: { view: BrowserView; driving: boolean; working: boolean; run: (command: BrowserCommand) => Promise<boolean> }) {
  const t = useTheme()
  const tab = activeTab(view)
  const web = !!tab && /^https?:/.test(tab.url)
  return <div testId="agent-browser-bar" style={{ display: 'flex', alignItems: 'center', height: 40, flexShrink: 0, gap: 4, paddingLeft: 8, paddingRight: 8, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
    {driving && <div role="group" aria-label="Navigation" style={{ display: 'flex', gap: 2 }}>
      <IconButton testId="agent-browser-back" icon={N.arrowLeft} motion="previewBack" size="sm" label="Back" disabled={!view.can_go_back} onClick={() => void run({ type: 'back' })} />
      <IconButton testId="agent-browser-forward" icon={N.arrowRight} motion="previewForward" size="sm" label="Forward" disabled={!view.can_go_forward} onClick={() => void run({ type: 'forward' })} />
      <ReloadButton loading={false} onClick={() => void run({ type: 'reload' })} />
    </div>}
    <Address url={tab?.url ?? ''} editable={driving} go={url => run({ type: 'go', url })} />
    {/* Stop is the agent's brake: with nothing running there is nothing to stop. */}
    {!driving && working && !view.stopped && <Button testId="agent-browser-stop" size="sm" variant="ghost" onClick={() => void run({ type: 'stop' })}>Stop</Button>}
    {driving
      ? <Button testId="agent-browser-release" size="sm" variant="primary" onClick={() => void run({ type: 'release' })}>Hand back</Button>
      : <Button testId="agent-browser-take" size="sm" variant={view.hand_over ? 'primary' : 'secondary'} onClick={() => void run({ type: 'take' })}>Take control</Button>}
    <Menu align="end" minWidth={188} testId="agent-browser-menu" trigger={() => <IconButton icon={A.menuPreview} motion="menuPreview" size="sm" label="Browser actions" />}>
      <MenuItem id="copy" icon={A.copyAddress} label="Copy address" disabled={!web} testId="agent-browser-copy" onSelect={() => void copyText(tab?.url ?? '')} />
      <MenuItem id="external" icon={A.openFileExternal} label="Open in your browser" disabled={!web} testId="agent-browser-external" onSelect={() => openUrl(tab?.url ?? '')} />
      <MenuSeparator />
      <MenuItem id="close" icon={A.closePreview} label="Close browser and sign out" testId="agent-browser-close" onSelect={() => void run({ type: 'close' })} />
    </Menu>
  </div>
}

/** Where the page is. The user can type another address while they have control. */
function Address({ url, editable, go }: { url: string; editable: boolean; go: (url: string) => Promise<boolean> }) {
  const t = useTheme()
  const [draft, setDraft] = useState<string | null>(null)
  const input = useRef<PublicInstance | null>(null)
  useEffect(() => { if (!editable) setDraft(null) }, [editable])
  const secure = url.startsWith('https:')
  const glyph = secure ? ICONS.shield : N.globe
  const box = { display: 'flex', alignItems: 'center', flexGrow: 1, flexBasis: 0, minWidth: 0, height: 28, gap: 6, paddingLeft: 8, paddingRight: 8, borderRadius: 8 } as const
  if (draft !== null) return <div style={{ ...box, backgroundColor: t.v('--color-background-elevated-secondary') }}>
    <Icon source={glyph} size={14} color={t.textSecondary} />
    <TextField bare mono autoFocus size="sm" ref={node => { input.current = node }} testId="agent-browser-address" label="Address" value={draft} placeholder="Enter an address" onChange={setDraft}
      onSubmit={() => { const next = draft.trim(); if (!next) setDraft(null); else void go(next).then(opened => { if (opened) setDraft(null) }) }}
      onBlur={() => setDraft(null)} onKeyDown={event => { if (event.key === 'escape') setDraft(null) }} shell={{ flexGrow: 1, height: 26 }} style={{ fontSize: 12 }} />
  </div>
  const text = <><Icon source={glyph} size={14} color={t.textSecondary} /><Label color={t.textSecondary} size={12} truncate style={{ pointerEvents: 'none' }}>{url ? url.replace(/^https?:\/\//, '') : 'New tab'}</Label></>
  return editable
    ? <div testId="agent-browser-address-rest" role="button" aria-label={`Address, ${url || 'empty'}`} tabIndex={0} onClick={() => setDraft(url)} onKeyDown={event => { if (event.key === 'enter' || event.key === 'space') setDraft(url) }} style={{ ...box, cursor: 'text', hover: { backgroundColor: t.buttonSecondary }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } }}>{text}</div>
    : <div testId="agent-browser-address-rest" style={box}>{text}</div>
}

/** One quiet line under the page: the step in hand, or whose turn it is. */
function Status({ view, working }: { view: BrowserView; working: boolean }) {
  const t = useTheme()
  const line = browserStatusLine(view, working)
  const agent = view.driver === 'agent' && !view.stopped && !view.hand_over
  return <div testId="agent-browser-status" role="status" aria-live="polite" aria-label={line} style={{ display: 'flex', alignItems: 'center', gap: 5, minHeight: 30, flexShrink: 0, paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, borderTopWidth: 1, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
    {(activeTab(view)?.loading || (agent && view.busy)) && <Spinner size={14} testId="agent-browser-loading" />}
    {agent
      ? <>{actionParts(line).map((part, index) => working && view.busy && index === 0 && !part.subject
          ? <Shimmer key={index} text={part.text} color={t.textSecondary} size={12} lineHeight={16} />
          : <Label key={index} color={part.subject && view.action ? t.text : t.textSecondary} size={12} lineHeight={16} truncate>{part.text}</Label>)}</>
      : <Label color={t.text} size={12} lineHeight={16} style={{ flexGrow: 1, minWidth: 0 }}>{line}</Label>}
  </div>
}

const CARD = { position: 'absolute', left: 16, right: 16, top: 16, display: 'flex', flexDirection: 'column', gap: 8, padding: 14, borderRadius: 12, borderWidth: 1 } as const

/** The user closed the last tab and still has control. */
function EmptyPage({ threadId, machineId }: { threadId: string; machineId?: string }) {
  useFollowBrowser(threadId, machineId, true, 720)
  return <div testId="agent-browser-no-tab" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}><DockEmpty icon={N.agentBrowser} title="No page open" body="Enter an address, or hand the browser back." instant /></div>
}

/** Why the tab in front shows nothing, in place of the last picture. */
function NoPage({ threadId, machineId, problem }: { threadId: string; machineId?: string; problem: string }) {
  useFollowBrowser(threadId, machineId, true, 720)
  return <div testId="agent-browser-problem" role="status" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}><DockEmpty icon={ICONS.alert} title="This page did not open" body={problem} instant /></div>
}

/** What the page asks. It waits for an answer: the user's while they have control, else the agent's. */
function PageDialog({ dialog, canAnswer, answer }: { dialog: NonNullable<BrowserView['dialog']>; canAnswer: boolean; answer: (accept: boolean, text?: string) => void }) {
  const t = useTheme()
  const [text, setText] = useState('')
  const reply = dialog.kind === 'prompt' ? text : undefined
  return <div testId="agent-browser-dialog" role="alertdialog" aria-label={`The page asks: ${dialog.message}`} style={{ ...CARD, backgroundColor: t.popover, borderColor: t.border }}>
    <Label color={t.textSecondary} size={12} lineHeight={16}>The page asks</Label>
    <Label color={t.text} size={13} lineHeight={18}>{dialog.message}</Label>
    {canAnswer && dialog.kind === 'prompt' && <TextField testId="agent-browser-dialog-text" label="Your answer" value={text} autoFocus onChange={setText} onSubmit={() => answer(true, text)} />}
    {canAnswer && <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
      <Button testId="agent-browser-dialog-cancel" size="sm" variant="ghost" onClick={() => answer(false)}>Cancel</Button>
      <Button testId="agent-browser-dialog-ok" size="sm" variant="secondary" onClick={() => answer(true, reply)}>OK</Button>
    </div>}
  </div>
}

import { AccountsHeaderAction } from './Accounts.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { useEnvironment } from '../shell/environment.ts'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { useApp } from '../state.ts'
import { useGpuix } from '@gpuix/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { PublicInstance } from '@gpuix/react'
import { setSettingsTitle } from './Breadcrumb.tsx'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { S } from './glyphs.ts'
import { getNav, setNav, useNav } from '../nav/store.ts'
import { noteRegionFocus, registerFocusRegion, useActiveRegion } from '../nav/focusRegions.ts'
import { ink, Label, REDUCED_MOTION, useMaterial, useTheme } from '../ui.tsx'
import { enterTransform } from '../motion/kit.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { useIconMotion, type IconMotion } from '../motion/iconMotion.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { PageBlock, SectionEnter, settingsOverlayOwnsEscape } from './controls.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Button } from '../kit/Button.tsx'
import { retrySettingsRead, useSettings, useSettingsConnection } from './store.ts'
import { settingsContentState, SettingsTabSkeleton } from './skeletons.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { AGENT_PAGES, agentPageFor, type AgentPage } from './agentPages.ts'
import { APPEARANCE_PAGES, appearancePageFor, type AppearancePage } from './appearancePages.ts'
import { PROJECT_PAGES, projectPageFor, type ProjectPage } from './projectPages.ts'
import { aimAt, pendingSection, SettingsList, type SettingsSectionId } from './anchor.ts'
import { searchSettings, type SettingsSearchResult, type SettingsTabId } from './sections.ts'
import { settingsSpoken } from './settingsSpoken.ts'
import { toastProblem } from '../problems/toast.ts'
import { General, Agents } from './primary.tsx'
import { BrowserUse } from './Browser.tsx'
import { Accounts, Integrations, Computer, Background } from './secondary.tsx'
import { Appearance } from './Appearance.tsx'
import { ThemeStudioSheetHost } from './ThemeStudioSheet.tsx'
import { Notifications } from './Notifications.tsx'
import { Keyboard } from './Keyboard.tsx'
import { About } from './About.tsx'
import { Storage } from './Storage.tsx'
import { Projects } from './Projects.tsx'
import { osLabels } from '../platform/os.ts'
import { Machines } from './Machines.tsx'
import { RemoteControl } from './RemoteControl.tsx'
import { PairedDevices } from './PairedDevices.tsx'
import { Plugins } from '../plugins/Plugins.tsx'
import { Skills } from '../skills/Skills.tsx'
import { Tools } from './Tools.tsx'
import { Memory } from './Memory.tsx'
import { glyph } from '../icons.tsx'

const MEMORY_GLYPH = glyph('ai-brain-01')

export const TABS = [
  ['general', 'General', 'Defaults for new threads and workspace behavior.', N.settings, 'defaults workspace behavior', 'settingsGeneral'],
  ['appearance', 'Appearance', 'Make Koko feel at home on your desktop.', N.sun, 'look feel', 'settingsAppearance'],
  ['notifications', 'Notifications', 'Choose when Koko gets your attention.', N.bell, '', 'settingsNotifications'],
  ['keyboard', 'Keyboard', 'Record, unassign, and reset keyboard shortcuts.', N.command, 'shortcuts keybindings hotkeys', 'settingsKeyboard'],
  ['memory', 'Memory', 'What your Pals and agents saved about you and your work. Edits apply to new conversations.', MEMORY_GLYPH, 'pals remember forget saved memories about you', 'notes'],
  ['agents', 'Agent providers', 'Manage the coding agents on your connected machine.', S.terminal, 'providers', 'settingsAgents'],
  ['accounts', 'Accounts', '', N.users, 'login sign in out email plan default project color work personal machines limit switch automatically share', 'settingsAccounts'],
  ['integrations', 'Integrations', 'Plugins and connectors for your agents.', S.integrations, 'tools mcp skills authentication', 'settingsIntegrations'],
  ['tools', 'Tools', 'MCP servers set up once on this machine and offered to the threads you choose.', S.mcp, 'mcp gateway servers connectors', 'settingsTools'],
  ['skills', 'Skills', 'Your skills on every machine, in the folders each agent reads. Copy one where it’s missing; nothing copies by itself.', S.skills, '', 'settingsSkills'],
  ['plugins', 'Plugins', 'Your agents’ plugins and marketplaces across machines. Review what they bring, then choose where to install them.', S.plugin, '', 'settingsPlugins'],
  ['projects', 'Projects', 'Manage projects, repositories, extra folders, worktrees, and global defaults.', N.folder, 'repositories folders group worktrees defaults', 'settingsProjects'],
  ['computer', 'Computer use', 'Let agents read and use apps on your computer.', S.computer, '', 'settingsComputer'],
  ['browser', 'Browser use', 'Let agents open and use web pages.', N.agentBrowser, '', 'settingsBrowser'],
  ['machines', 'Machines', 'Your network: the machines you code on, and which ones can run agents for you.', N.server, '', 'settingsMachines'],
  ['devices', 'Paired devices', 'Phones and other devices that reach all your machines.', S.devices, '', 'settingsDevices'],
  ['remote', 'Remote control', 'See and use this computer’s screen from your other devices.', S.remote, 'desktop vnc rdp share', 'settingsRemote'],
  ['background', 'Background activity', 'Manage idle agents, terminals, and power use.', S.backgroundTray, 'activity', 'settingsBackground'],
  ['storage', 'Storage', `The space Koko’s threads and files use ${osLabels().onThisComputer}.`, S.storage, '', 'settingsStorage'],
  ['about', 'About', 'App version, updates, and connected machine.', N.info, '', 'settingsAbout'],
] as const
export type Tab = SettingsTabId
let lastTab: Tab = 'general'
const tabListeners = new Set<() => void>()
/** The save failure already shown, so reopening Settings doesn't show it again. */
let toasted: unknown = null
/** Open Settings on `tab`, scrolled to `section` when given (a stable id on its `<Section>`; `anchor.ts`). */
export function openSettings({ tab, section, control }: { tab: Tab; section?: SettingsSectionId; control?: string }) {
 aimAt(section ?? null, control ?? null)
 lastTab = tab; setSettingsTitle(TABS.find(item => item[0] === tab)![1]);
 for (const listener of tabListeners) listener()
 if (!getNav().settingsOpen) setNav({ settingsOpen: true })
}
export const openSettingsTab = (tab: Tab) => openSettings({ tab })
const GROUPS = [{ label: 'Personal', ids: ['general', 'appearance', 'notifications', 'keyboard', 'memory'] }, { label: 'Coding', ids: ['agents', 'accounts', 'integrations', 'tools', 'skills', 'plugins', 'projects', 'computer', 'browser'] }, { label: 'System', ids: ['machines', 'devices', 'remote', 'background', 'storage', 'about'] }]

export function SettingsScreen() {
  const environment = useEnvironment()
  const t = useTheme()
  const g = useGlass()
  const connectionStatus = useApp((s) => s.status)
  const iconMotionTransform = useIconMotion()
  const fills = useMaterial()
  const { renderer } = useGpuix()
  const [previousFocus] = useState(() => renderer?.getFocusedElementId?.())
  const [tab, setTab] = useState<Tab>(lastTab)
  const [agentPage, setAgentPage] = useState(() => agentPageFor(pendingSection()))
  const [appearancePage, setAppearancePage] = useState(() => appearancePageFor(pendingSection()))
  const [projectPage, setProjectPage] = useState(() => projectPageFor(pendingSection()))
  const [query, setQuery] = useState('')
  // Keep pointer navigation batched with its local keyboard/search state.
  // External rail/menu entries notify this mounted screen, or seed lastTab.
  useEffect(() => {
    const changed = () => {
      const targetSection = pendingSection()
      setTab(lastTab)
      setAgentPage(agentPageFor(targetSection))
      setAppearancePage(appearancePageFor(targetSection))
      setProjectPage(projectPageFor(targetSection))
      setQuery('')
      setPointerSwitch(false)
    }
    tabListeners.add(changed)
    return () => { tabListeners.delete(changed) }
  }, [])
  const [keyboard, setKeyboard] = useState(false)
  const [hoverTab, setHoverTab] = useState<string | null>(null)
  const [focusTab, setFocusTab] = useState<string | null>(null)
  // A tab chosen by pointer rises in (heading and first section, `settings-section-in`); the keyboard, search and links from elsewhere show it at once.
  const [pointerSwitch, setPointerSwitch] = useState(false)
  const sectionEnter = useMemo(() => { let n = 0; return { play: pointerSwitch, next: () => n++ } }, [tab, pointerSwitch])
  const { settings, error, readError } = useSettings()
  useSettingsConnection()
  // A failed save goes back to the saved value and says so in a toast: a line above the list would push the page down.
  useEffect(() => { if (error && error !== toasted) { toasted = error; toastProblem(error.error, { action: error.action, id: 'settings-save' }) } }, [error])
  const listNode = useRef<PublicInstance | null>(null)
  // Settings is two F6 areas: the section list and the content pane. The list
  // remembers the open section; ↑/↓ walk it, Enter opens.
  const tabRefs = useRef(new Map<string, PublicInstance>())
  const contentNode = useRef<PublicInstance | null>(null)
  const tabLive = useRef(tab)
  tabLive.current = tab
  useEffect(() => registerFocusRegion('settings-sections', {
    focus: () => {
      const el = tabRefs.current.get(`tab:${tabLive.current}`)
      if (!el) return false
      renderer?.focusElement?.(el.id)
      renderer?.scrollIntoView?.(el.id)
      return true
    },
    visible: () => getNav().settingsOpen,
  }), [renderer])
  useEffect(() => registerFocusRegion('settings-content', {
    focus: () => {
      if (!contentNode.current) return false
      renderer?.focusElement?.(contentNode.current.id)
      return true
    },
    visible: () => getNav().settingsOpen,
  }), [renderer])
  const activeRegion = useActiveRegion()
  const keyboardNav = useNav((s) => s.keyboardNav)
  const ring = (id: string) => activeRegion === id && keyboardNav ? { boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1, color: t.v('--ring'), inset: true }] } : {}
  const moveTabFocus = (from: string, direction: 1 | -1) => {
    const items = rows.flatMap((row) => 'item' in row ? [row.item[0]] : [])
    const at = items.indexOf(from as Tab)
    const next = items[Math.max(0, Math.min(items.length - 1, at + direction))]
    const el = next ? tabRefs.current.get(`tab:${next}`) : undefined
    if (el) { renderer?.focusElement?.(el.id); renderer?.scrollIntoView?.(el.id) }
  }
  useEffect(() => {
    return () => { if (previousFocus != null) queueMicrotask(() => renderer?.focusElement?.(previousFocus)) }
  }, [renderer, previousFocus])
  const select = (next: Tab, key = false) => { openSettingsTab(next); setKeyboard(key); setPointerSwitch(!key && next !== tab); setQuery('') }
  // A search result lands on its section (scroll, tint, focus: `anchor.ts`), or opens its tab at the top.
  const selectResult = (result: SettingsSearchResult, key = false) => {
    if (result.kind === 'section') { openSettings({ tab: result.tab, section: result.section }); setKeyboard(key); setPointerSwitch(false); setQuery('') }
    else if (result.kind === 'control') { openSettings({ tab: result.tab, section: result.section, control: result.control }); setKeyboard(key); setPointerSwitch(false); setQuery('') }
    else select(result.tab, key)
  }
  const close = (fromKeyboard = false) => setNav({ settingsOpen: false, keyboardNav: fromKeyboard, panelInstant: fromKeyboard })
  const current = TABS.find((item) => item[0] === tab)!
  const searching = query.trim().length > 0
  const results = searching ? searchSettings(query, TABS.map((item) => ({ id: item[0], label: item[1], description: item[2], keywords: item[4] }))) : []
  const emptyText = `No settings match “${query}”.`
  const spoken = settingsSpoken({ query, results: results.length, emptyText })
  const rows: ({ group: string } | { item: typeof TABS[number] })[] = []
  if (!searching) for (const group of GROUPS) {
    const items = TABS.filter((item) => group.ids.includes(item[0]))
    if (items.length) { rows.push({ group: group.label }); rows.push(...items.map((item) => ({ item }))) }
  }
  const resultKey = (result: SettingsSearchResult) => result.kind === 'control' ? `control:${result.control}` : result.kind === 'section' ? `section:${result.section}` : `tab:${result.tab}`
  const moveResultFocus = (from: string, direction: 1 | -1) => {
    const keys = results.map(resultKey)
    const next = keys[Math.max(0, Math.min(keys.length - 1, keys.indexOf(from) + direction))]
    const el = next ? tabRefs.current.get(next) : undefined
    if (el) { renderer?.focusElement?.(el.id); renderer?.scrollIntoView?.(el.id) }
  }
  let offset = 0
  let pillTop = -1
  for (const row of rows) {
    if ('group' in row) offset += (offset ? 12 : 0) + 33
    else { if (row.item[0] === tab) pillTop = offset; offset += 30 }
  }
  const content = tab === 'general' ? <General /> : tab === 'remote' ? <RemoteControl /> : tab === 'appearance' ? <Appearance page={appearancePage} /> : tab === 'agents' ? <Agents page={agentPage} /> : tab === 'about' ? <About /> : tab === 'notifications' ? <Notifications /> : tab === 'keyboard' ? <Keyboard /> : tab === 'memory' ? <Memory /> : tab === 'background' ? <Background /> : tab === 'storage' ? <Storage /> : tab === 'projects' ? <Projects page={projectPage} /> : tab === 'accounts' ? <Accounts /> : tab === 'machines' ? <Machines /> : tab === 'devices' ? <PairedDevices /> : tab === 'integrations' ? <Integrations /> : tab === 'tools' ? <Tools /> : tab === 'plugins' ? <Plugins /> : tab === 'skills' ? <Skills /> : tab === 'browser' ? <BrowserUse /> : <Computer />
  const contentState = settingsContentState({ tab, hasSettings: !!settings, hasReadError: !!readError, connectionStatus })
  return <div testId="page-settings" onKeyDown={(e) => { if (e.key === 'tab' && settingsOverlayOwnsEscape()) e.preventDefault() /* Tab navigation is the window default; an open overlay keeps it */; if (e.key === 'escape' && !settingsOverlayOwnsEscape()) { if (query) setQuery(''); else close(true) } }} style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
    <div testId="settings-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <div onMouseDown={() => noteRegionFocus('settings-sections')} style={{ display: 'flex', flexDirection: 'column', width: 256, flexShrink: 0, paddingLeft: 6, paddingRight: 6, paddingTop: 8, paddingBottom: 12, backgroundColor: fills.panel, borderTopLeftRadius: 12, borderBottomLeftRadius: 12, ...ring('settings-sections') }}>
      <div testId="settings-back" tabIndex={0} autoFocus onMouseEnter={() => setHoverTab('back')} onMouseLeave={() => setHoverTab(null)} onFocus={() => setFocusTab('back')} onBlur={() => setFocusTab(null)} onClick={() => close()} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') close(true) }} style={{ display: 'flex', alignItems: 'center', height: 28, flexShrink: 0, gap: 8, paddingLeft: 8, borderRadius: 8, hover: { backgroundColor: t.hover } }}><div paintTransform={iconMotionTransform?.('settingsBack', hoverTab === 'back' || focusTab === 'back')} style={{ display: 'flex', flexShrink: 0 }}><Icon source={N.arrowLeft} size={16} color={t.iconSecondary} /></div><Label color={t.text} size={14} lineHeight={21}>Back to workspace</Label></div>
      <div style={{ display: 'flex', flexShrink: 0, paddingTop: 8, paddingBottom: 8 }}><SearchField testId="settings-search" label="Search settings" placeholder="Search settings…" value={query} onChange={setQuery} width="100%" onSubmit={() => { if (results[0]) selectResult(results[0], true) }} onKeyDown={(e) => { if (e.key === 'escape' && !settingsOverlayOwnsEscape()) { if (query) setQuery(''); else close(true) } }} /></div>
      {/* Back and search stay fixed; only the category menu scrolls, so every category stays reachable at short window heights. The pill lives inside the scrolling column and tracks its tab. */}
      <div testId="settings-menu" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, overflowY: 'scroll' }}>
      <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
        {/* `t-tabs` (250 ms smooth-out): the pill sits in the first row's slot and is moved by paint (`paintTransform` translation); the keyboard moves it at once. */}
        {!query && pillTop >= 0 && <div paintTransform={PATCHED_NATIVE ? { initial: false, animate: { translateY: pillTop }, transition: { duration: keyboard || REDUCED_MOTION ? 0 : DURATION.fast, ease: [...EASE.smoothOut] }, retain: true } : undefined} style={{ position: 'absolute', left: 0, right: 0, top: PATCHED_NATIVE ? 0 : pillTop, height: 28, borderRadius: 6, backgroundColor: t.v('--sidebar-accent-active'), pointerEvents: 'none' }} />}
        {!searching && rows.map((row) => 'group' in row ? <div key={row.group} style={{ display: 'flex', alignItems: 'flex-start', paddingTop: 4, height: 33, marginTop: rows.indexOf(row) === 0 ? 0 : 12, paddingLeft: 8 }}><Label color={t.textSecondary} size={14} lineHeight={21} weight={500}>{row.group}</Label></div> : <div key={row.item[0]} testId={`settings-tab-${row.item[0]}`} ref={(el) => { if (el) tabRefs.current.set(`tab:${row.item[0]}`, el); else tabRefs.current.delete(`tab:${row.item[0]}`) }} tabIndex={0} aria-label={row.item[1]} onClick={() => select(row.item[0])} onMouseEnter={() => setHoverTab(row.item[0])} onMouseLeave={() => setHoverTab(null)} onFocus={() => { setFocusTab(row.item[0]); noteRegionFocus('settings-sections') }} onBlur={() => setFocusTab(null)} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') select(row.item[0], true); else if (e.key === 'down') moveTabFocus(row.item[0], 1); else if (e.key === 'up') moveTabFocus(row.item[0], -1) }} style={{ display: 'flex', position: 'relative', alignItems: 'center', height: 28, marginBottom: 2, paddingLeft: 8, paddingRight: 8, gap: 8, borderRadius: 6, hover: { backgroundColor: row.item[0] === tab ? 'transparent' : t.hover } }}><div paintTransform={iconMotionTransform?.(row.item[5] as IconMotion, hoverTab === row.item[0] || focusTab === row.item[0] || row.item[0] === tab)} style={{ display: 'flex', flexShrink: 0 }}><Icon source={row.item[3]} size={16} color={t.text} /></div><Label color={t.text} size={14} lineHeight={21}>{row.item[1]}</Label></div>)}
        {searching && results.map((result, index) => { const key = resultKey(result); const tabItem = TABS.find((item) => item[0] === result.tab)!; const icon = tabItem[3]; return <div key={key} testId={result.kind === 'control' ? `settings-result-${result.control}` : result.kind === 'section' ? `settings-result-${result.section}` : `settings-tab-${result.tab}`} ref={(el) => { if (el) tabRefs.current.set(key, el); else tabRefs.current.delete(key) }} tabIndex={0} aria-label={result.kind === 'control' ? `${result.title}, ${result.sectionTitle}, ${result.tabLabel}` : result.kind === 'section' ? `${result.title}, ${result.tabLabel}` : result.tabLabel} onClick={() => selectResult(result)} onMouseEnter={() => setHoverTab(resultKey(result))} onMouseLeave={() => setHoverTab(null)} onFocus={() => { setFocusTab(resultKey(result)); noteRegionFocus('settings-sections') }} onBlur={() => setFocusTab(null)} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') selectResult(result, true); else if (e.key === 'down') moveResultFocus(key, 1); else if (e.key === 'up') moveResultFocus(key, -1) }} style={{ display: 'flex', position: 'relative', alignItems: 'center', height: 28, marginBottom: 2, paddingLeft: 8, paddingRight: 8, gap: 8, borderRadius: 6, backgroundColor: index === 0 ? t.v('--sidebar-accent-active') : 'transparent', hover: { backgroundColor: t.hover } }}><div paintTransform={iconMotionTransform?.(tabItem[5] as IconMotion, hoverTab === resultKey(result) || focusTab === resultKey(result) || index === 0)} style={{ display: 'flex', flexShrink: 0 }}><Icon source={icon} size={16} color={t.text} /></div><Label color={t.text} size={14} lineHeight={21} truncate style={{ flexGrow: 1, minWidth: 0 }}>{result.kind === 'tab' ? result.tabLabel : result.title}</Label>{result.kind !== 'tab' && <Label color={t.textSecondary} size={12} lineHeight={18} truncate style={{ flexShrink: 1, minWidth: 0 }}>{result.kind === 'control' ? `${result.sectionTitle} · ${result.tabLabel}` : result.tabLabel}</Label>}</div> })}
        {searching && !results.length && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4, padding: 8 }}><Label color={t.textSecondary} size={14} lineHeight={21}>{emptyText}</Label><Button testId="settings-clear-search" variant="ghost" size="sm" onClick={() => setQuery('')}>Clear search</Button></div>}
      </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0, gap: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 8 }}><div style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: ink(t, 0.58 * 0.5) }} /><Label color={t.textSecondary} size={14} lineHeight={21}>{environment.name}</Label></div>
    </div>
    <div ref={contentNode} tabIndex={0} onMouseDown={() => noteRegionFocus('settings-content')} onFocus={() => noteRegionFocus('settings-content')} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0, backgroundColor: fills.content, ...ring('settings-content') }}>
      {tab === 'agents' && <div testId="agent-page-header" style={{ display: 'flex', justifyContent: 'center', flexShrink: 0, paddingLeft: 40, paddingRight: 40, paddingTop: 26, paddingBottom: 20 }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 680, gap: 16 }}>
          <Label color={t.text} size={28} lineHeight={33.6} weight={600}>{current[1]}</Label>
          <Segmented fill segmentPadX={4} testId="agent-page" aria-label="Agent provider settings" options={AGENT_PAGES} value={agentPage}
            onChange={(value) => { aimAt(null); setAgentPage(value as AgentPage) }} />
        </div>
      </div>}
      {tab === 'appearance' && <div testId="appearance-page-header" style={{ display: 'flex', justifyContent: 'center', flexShrink: 0, paddingLeft: 40, paddingRight: 40, paddingTop: 26, paddingBottom: 20 }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 680, gap: 16 }}>
          <Label color={t.text} size={28} lineHeight={33.6} weight={600}>{current[1]}</Label>
          <Segmented fill segmentPadX={4} testId="appearance-page" aria-label="Appearance settings" options={APPEARANCE_PAGES} value={appearancePage}
            onChange={(value) => { aimAt(null); setAppearancePage(value as AppearancePage) }} />
        </div>
      </div>}
      {tab === 'projects' && <div testId="projects-page-header" style={{ display: 'flex', justifyContent: 'center', flexShrink: 0, paddingLeft: 40, paddingRight: 40, paddingTop: 26, paddingBottom: 20 }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 680, gap: 16 }}>
          <Label color={t.text} size={28} lineHeight={33.6} weight={600}>{current[1]}</Label>
          <Segmented fill segmentPadX={4} testId="projects-page" aria-label="Project settings" options={PROJECT_PAGES} value={projectPage}
            onChange={(value) => { aimAt(null); setProjectPage(value as ProjectPage) }} />
        </div>
      </div>}
      <SettingsList.Provider value={listNode}><SectionEnter.Provider value={sectionEnter}><virtual-list key={tab === 'agents' ? 'agents-' + agentPage : tab === 'appearance' ? 'appearance-' + appearancePage : tab === 'projects' ? 'projects-' + projectPage : tab} ref={listNode} testId="settings-content" style={{ flexGrow: 1, minHeight: 0 }}>
        {tab !== 'agents' && tab !== 'appearance' && tab !== 'projects' && <div key="heading" paintTransform={pointerSwitch ? enterTransform('section') : undefined} style={{ display: 'flex', justifyContent: 'center', width: '100%', paddingTop: 26, paddingBottom: 34, paddingLeft: 40, paddingRight: 40 }}><div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 680, gap: 9, position: 'relative' }}><div style={{display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:16}}><Label color={t.text} size={28} lineHeight={33.6} weight={600}>{current[1]}</Label>{tab === 'accounts' && <AccountsHeaderAction/>}</div>{current[2] && <Label color={t.textSecondary} size={14} lineHeight={22.4}>{current[2]}</Label>}</div></div>}
        {contentState === 'loading' && <SettingsTabSkeleton tab={tab} agentPage={agentPage} projectPage={projectPage} />}
        {contentState === 'error' && readError && (
          <PageBlock key="settings-load-error">
            <div style={{ ...settingsCardStyle(t, g), padding: 18, marginBottom: 30 }}>
              <GlassEdge radius={12} color={g.highlight} />
              <ProblemLine error={readError.error} action={readError.action} retry={() => void retrySettingsRead()} testId="settings-load-problem" />
            </div>
          </PageBlock>
        )}
        {contentState === 'offline' && (
          <PageBlock key="settings-offline">
            <div testId="settings-offline" style={{ ...settingsCardStyle(t, g), display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: 18, marginBottom: 30 }}>
              <GlassEdge radius={12} color={g.highlight} />
              <Label color={t.textSecondary} size={14} lineHeight={21.7} style={{ flexGrow: 1, minWidth: 0 }}>
                Koko is not connected to a machine. Reconnect to view and change these settings.
              </Label>
              <Button size="sm" onClick={() => void retrySettingsRead()}>Try again</Button>
            </div>
          </PageBlock>
        )}
        {contentState === 'content' && content}
        <div key="bottom" style={{ height: 64 }} />
      </virtual-list></SectionEnter.Provider></SettingsList.Provider>
    </div>
    <ThemeStudioSheetHost />
  </div>
}


import { AccountsHeaderAction } from './Accounts.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { useEnvironment } from '../shell/environment.ts'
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
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { SectionEnter, settingsOverlayOwnsEscape } from './controls.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { prepareSearchQuery, rankSearchMatches } from '../../../../packages/koko-client/src/searchText.ts'
import { Button } from '../kit/Button.tsx'
import { refreshSettings, useSettings, useSettingsConnection } from './store.ts'
import { aimAt, SettingsList, type SettingsSectionId } from './anchor.ts'
import { toastProblem } from '../problems/toast.ts'
import { General, Agents } from './primary.tsx'
import { Accounts, Integrations, Computer, Background } from './secondary.tsx'
import { Appearance } from './Appearance.tsx'
import { Notifications } from './Notifications.tsx'
import { About } from './About.tsx'
import { Storage } from './Storage.tsx'
import { Projects } from './Projects.tsx'
import { osLabels } from '../platform/os.ts'
import { Machines } from './Machines.tsx'
import { PairedDevices } from './PairedDevices.tsx'
import { Plugins } from '../plugins/Plugins.tsx'
import { Skills } from '../skills/Skills.tsx'

export const TABS = [
  ['general', 'General', 'Defaults for new threads and workspace behavior.', N.settings, 'default agent permissions worktree titles close notes preview files editor open in wrap lines source control commit message pull request writing style conventional'],
  ['appearance', 'Appearance', 'Make Koko feel at home on your desktop.', N.sun, 'theme light dark system translucent glass window solid opacity blur sidebar advanced content surface reset diff layout unified split side by side'],
  ['notifications', 'Notifications', 'Choose when Koko gets your attention.', N.bell, 'alerts sound permission finishes fails input'],
  ['agents', 'Agent providers', 'Manage the coding agents on your connected machine.', S.terminal, 'harness install updates claude codex cursor opencode pi omp profiles sdk delegation coordinator autonomy models compaction compact idle cache auto-compact threshold acp registry agent client protocol goose gemini local command api key'],
  ['accounts', 'Accounts', '', N.users, 'login sign in out email plan default project color work personal machines limit switch automatically share'],
  ['integrations', 'Integrations', 'Plugins and connectors for your agents.', S.plugin, 'tools mcp skills authentication'],
  ['skills', 'Skills', 'Your skills on every machine, in the folders each agent reads. Copy one where it’s missing; nothing copies by itself.', S.skills, 'skills skill.md claude codex agents cursor opencode pi omp copy sync machines different missing replace'],
  ['plugins', 'Plugins', 'Your agents’ plugins and marketplaces across machines. Review what they bring, then choose where to install them.', S.plugin, 'plugins packages marketplaces extensions copy sync machines missing different'],
  ['projects', 'Projects', 'What happens when a project’s threads settle, and the space its worktrees take.', N.folder, 'project settle idle archive stop dev server port process worktree disk space build output clean target node_modules'],
  ['computer', 'Computer use', 'Let agents read and use apps on your computer.', N.laptop, 'cuadriver agent-desktop driver screen accessibility recording cursor'],
  ['machines', 'Machines', 'Your network: the machines you code on, and which ones can run agents for you.', N.laptop, 'network tailscale tailnet add code pair remote ssh status version update pause remove glyph'],
  ['devices', 'Paired devices', 'Phones and other devices that reach all your machines.', N.users, 'phone pair qr code ipad iphone android invitation'],
  ['background', 'Background activity', 'Manage idle agents, terminals, and power use.', S.backgroundTray, 'memory warm shells daemon battery awake sleep power'],
  ['storage', 'Storage', `The space Koko’s threads and files use ${osLabels().onThisComputer}.`, S.storage, 'storage disk space database size vacuum compact images files reclaim'],
  ['about', 'About', 'App version, updates, and connected machine.', N.info, 'protocol host data folder cli path whats new release history changelog version notes'],
] as const
export type Tab = typeof TABS[number][0]
let lastTab: Tab = 'general'
const tabListeners = new Set<() => void>()
/** The save failure already shown, so reopening Settings doesn't show it again. */
let toasted: unknown = null
/** Open Settings on `tab`, scrolled to `section` when given (a stable id on its `<Section>`; `anchor.ts`). */
export function openSettings({ tab, section }: { tab: Tab; section?: SettingsSectionId }) {
 aimAt(section ?? null)
 lastTab = tab; setSettingsTitle(TABS.find(item => item[0] === tab)![1]);
 for (const listener of tabListeners) listener()
 if (!getNav().settingsOpen) setNav({ settingsOpen: true })
}
export const openSettingsTab = (tab: Tab) => openSettings({ tab })
const GROUPS = [{ label: 'Personal', ids: ['general', 'appearance', 'notifications'] }, { label: 'Coding', ids: ['agents', 'accounts', 'integrations', 'skills', 'plugins', 'projects', 'computer'] }, { label: 'System', ids: ['machines', 'devices', 'background', 'storage', 'about'] }]

export function SettingsScreen() {
  const environment = useEnvironment()
  const t = useTheme()
  const fills = useMaterial()
  const { renderer } = useGpuix()
  const [previousFocus] = useState(() => renderer?.getFocusedElementId?.())
  const [tab, setTab] = useState<Tab>(lastTab)
  const [query, setQuery] = useState('')
  // Keep pointer navigation batched with its local keyboard/search state.
  // External rail/menu entries notify this mounted screen, or seed lastTab.
  useEffect(() => {
    const changed = () => { setTab(lastTab); setQuery(''); setPointerSwitch(false) }
    tabListeners.add(changed)
    return () => { tabListeners.delete(changed) }
  }, [])
  const [keyboard, setKeyboard] = useState(false)
  // A tab chosen by pointer rises in (heading and first section, `settings-section-in`); the keyboard, search and links from elsewhere show it at once.
  const [pointerSwitch, setPointerSwitch] = useState(false)
  const sectionEnter = useMemo(() => { let n = 0; return { play: pointerSwitch, next: () => n++ } }, [tab, pointerSwitch])
  const { settings, error } = useSettings()
  useSettingsConnection()
  // A failed save goes back to the saved value and says so in a toast: a line above the list would push the page down.
  const saveError = error?.action === 'read the settings' ? null : error
  useEffect(() => { if (saveError && saveError !== toasted) { toasted = saveError; toastProblem(saveError.error, { action: saveError.action, id: 'settings-save' }) } }, [saveError])
  const listNode = useRef<PublicInstance | null>(null)
  // Settings is two F6 areas: the section list and the content pane. The list
  // remembers the open section; ↑/↓ walk it, Enter opens.
  const tabRefs = useRef(new Map<string, PublicInstance>())
  const contentNode = useRef<PublicInstance | null>(null)
  const tabLive = useRef(tab)
  tabLive.current = tab
  useEffect(() => registerFocusRegion('settings-sections', {
    focus: () => {
      const el = tabRefs.current.get(tabLive.current)
      if (!el) return false
      renderer?.focusElement?.(el.id)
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
    const el = next ? tabRefs.current.get(next) : undefined
    if (el) renderer?.focusElement?.(el.id)
  }
  useEffect(() => {
    return () => { if (previousFocus != null) queueMicrotask(() => renderer?.focusElement?.(previousFocus)) }
  }, [renderer, previousFocus])
  const select = (next: Tab, key = false) => { openSettingsTab(next); setKeyboard(key); setPointerSwitch(!key && next !== tab); setQuery('') }
  const close = (fromKeyboard = false) => setNav({ settingsOpen: false, keyboardNav: fromKeyboard, panelInstant: fromKeyboard })
  const current = TABS.find((item) => item[0] === tab)!
  const matches = query.trim() ? rankSearchMatches(TABS, (item) => `${item[1]} ${item[2]} ${item[4]}`, prepareSearchQuery(query)).map((entry) => entry.item) : TABS
  const rows: ({ group: string } | { item: typeof TABS[number] })[] = []
  for (const group of GROUPS) {
    const items = matches.filter((item) => group.ids.includes(item[0]))
    if (items.length) { rows.push({ group: group.label }); rows.push(...items.map((item) => ({ item }))) }
  }
  let offset = 0
  let pillTop = -1
  for (const row of rows) {
    if ('group' in row) offset += (offset ? 12 : 0) + 33
    else { if (row.item[0] === tab) pillTop = offset; offset += 30 }
  }
  const content = tab === 'general' ? <General /> : tab === 'appearance' ? <Appearance /> : tab === 'agents' ? <Agents /> : tab === 'about' ? <About /> : tab === 'notifications' ? <Notifications /> : tab === 'background' ? <Background /> : tab === 'storage' ? <Storage /> : tab === 'projects' ? <Projects /> : tab === 'accounts' ? <Accounts /> : tab === 'machines' ? <Machines /> : tab === 'devices' ? <PairedDevices /> : tab === 'integrations' ? <Integrations /> : tab === 'plugins' ? <Plugins /> : tab === 'skills' ? <Skills /> : <Computer />
  return <div testId="page-settings" onKeyDown={(e) => { if (e.key === 'tab' && settingsOverlayOwnsEscape()) e.preventDefault() /* Tab navigation is the window default; an open overlay keeps it */; if (e.key === 'escape' && !settingsOverlayOwnsEscape()) { if (query) setQuery(''); else close(true) } }} style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
    <div onMouseDown={() => noteRegionFocus('settings-sections')} style={{ display: 'flex', flexDirection: 'column', width: 256, flexShrink: 0, paddingLeft: 6, paddingRight: 6, paddingTop: 8, paddingBottom: 12, backgroundColor: fills.sidebar, borderTopLeftRadius: 12, borderBottomLeftRadius: 12, ...ring('settings-sections') }}>
      <div testId="settings-back" tabIndex={0} autoFocus onClick={() => close()} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') close(true) }} style={{ display: 'flex', alignItems: 'center', height: 28, gap: 8, paddingLeft: 8, borderRadius: 8, hover: { backgroundColor: t.hover } }}><Icon source={N.arrowLeft} size={16} color={t.iconSecondary} /><Label color={t.text} size={14} lineHeight={21}>Back to workspace</Label></div>
      <div style={{ display: 'flex', paddingTop: 8, paddingBottom: 8 }}><SearchField testId="settings-search" label="Search settings" placeholder="Search settings…" value={query} onChange={setQuery} width="100%" onSubmit={() => { if (matches[0]) select(matches[0][0], true) }} onKeyDown={(e) => { if (e.key === 'escape' && !settingsOverlayOwnsEscape()) { if (query) setQuery(''); else close(true) } }} /></div>
      <div style={{ position: 'relative', display: 'flex', flexDirection: 'column' }}>
        {/* `t-tabs` (250 ms smooth-out): the pill sits in the first row's slot and is moved by paint (`paintTransform` translation); the keyboard moves it at once. */}
        {!query && pillTop >= 0 && <div paintTransform={PATCHED_NATIVE ? { initial: false, animate: { translateY: pillTop }, transition: { duration: keyboard || REDUCED_MOTION ? 0 : DURATION.fast, ease: [...EASE.smoothOut] }, retain: true } : undefined} style={{ position: 'absolute', left: 0, right: 0, top: PATCHED_NATIVE ? 0 : pillTop, height: 28, borderRadius: 6, backgroundColor: t.v('--sidebar-accent-active'), pointerEvents: 'none' }} />}
        {rows.map((row) => 'group' in row ? <div key={row.group} style={{ display: 'flex', alignItems: 'flex-start', paddingTop: 4, height: 33, marginTop: rows.indexOf(row) === 0 ? 0 : 12, paddingLeft: 8 }}><Label color={t.textSecondary} size={14} lineHeight={21} weight={500}>{row.group}</Label></div> : <div key={row.item[0]} testId={`settings-tab-${row.item[0]}`} ref={(el) => { if (el) tabRefs.current.set(row.item[0], el); else tabRefs.current.delete(row.item[0]) }} tabIndex={0} aria-label={row.item[1]} onClick={() => select(row.item[0])} onFocus={() => noteRegionFocus('settings-sections')} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') select(row.item[0], true); else if (e.key === 'down') moveTabFocus(row.item[0], 1); else if (e.key === 'up') moveTabFocus(row.item[0], -1) }} style={{ display: 'flex', position: 'relative', alignItems: 'center', height: 28, marginBottom: 2, paddingLeft: 8, gap: 8, borderRadius: 6, hover: { backgroundColor: row.item[0] === tab ? 'transparent' : t.hover } }}><Icon source={row.item[3]} size={16} color={t.text} /><Label color={t.text} size={14} lineHeight={21}>{row.item[1]}</Label></div>)}
        {!matches.length && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4, padding: 8 }}><Label color={t.textSecondary} size={14} lineHeight={21}>{`No settings match “${query}”.`}</Label><Button testId="settings-clear-search" variant="ghost" size="sm" onClick={() => setQuery('')}>Clear search</Button></div>}
      </div>
      <div style={{ flexGrow: 1 }} /><div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 8 }}><div style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: ink(t, 0.58 * 0.5) }} /><Label color={t.textSecondary} size={14} lineHeight={21}>{environment.name}</Label></div>
    </div>
    <div ref={contentNode} tabIndex={0} onMouseDown={() => noteRegionFocus('settings-content')} onFocus={() => noteRegionFocus('settings-content')} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0, ...ring('settings-content') }}>
      {error && !saveError && <div style={{ padding: 16 }}><ProblemLine error={error.error} action={error.action} retry={() => void refreshSettings()} testId="settings-problem" /></div>}
      <SettingsList.Provider value={listNode}><SectionEnter.Provider value={sectionEnter}><virtual-list key={tab} ref={listNode} testId="settings-content" style={{ flexGrow: 1, minHeight: 0 }}>
        <div key="heading" paintTransform={pointerSwitch ? enterTransform('section') : undefined} style={{ display: 'flex', justifyContent: 'center', width: '100%', paddingTop: 26, paddingBottom: 34, paddingLeft: 40, paddingRight: 40 }}><div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 680, gap: 9, position: 'relative' }}><div style={{display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:16}}><Label color={t.text} size={28} lineHeight={33.6} weight={600}>{current[1]}</Label>{tab === 'accounts' && <AccountsHeaderAction/>}</div>{current[2] && <Label color={t.textSecondary} size={14} lineHeight={22.4}>{current[2]}</Label>}</div></div>
        {!settings && <div key="loading" style={{ padding: 40 }}><Label color={t.textSecondary}>Reading settings…</Label></div>}
        {settings && content}
        <div key="bottom" style={{ height: 64 }} />
      </virtual-list></SectionEnter.Provider></SettingsList.Provider>
    </div>
  </div>
}


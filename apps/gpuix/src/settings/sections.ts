// The settings search index (#444): every named section inside a tab, with the
// words that should find it. Keep this beside the section definitions in
// spirit: adding or renaming a `<Section>` means updating its entry here in
// the same change, and a renamed or moved setting keeps its old words in
// `keywords` as aliases landing on its new home. The `id` is the stable
// landing target (`anchor.ts`); it goes on the `<Section id=…>` itself, so a
// title can change without breaking a link or a search result.
import { foldSearchText, matchSearchText, prepareSearchQuery, prepareSearchText } from '../../../../packages/koko-client/src/searchText.ts'

export type SettingsTabId =
  | 'general' | 'appearance' | 'notifications' | 'keyboard' | 'memory' | 'agents' | 'accounts' | 'integrations' | 'tools'
  | 'skills' | 'plugins' | 'projects' | 'computer' | 'browser' | 'machines' | 'devices' | 'remote'
  | 'background' | 'storage' | 'about'

export interface SettingsSectionEntry {
  id: string
  tab: SettingsTabId
  /** The section's heading as shown on the page. */
  title: string
  /** Row titles, synonyms, and former names or homes (aliases), space separated. */
  keywords: string
}

const section = (id: string, tab: SettingsTabId, title: string, keywords: string): SettingsSectionEntry => ({ id, tab, title, keywords })

export const SETTINGS_SECTIONS = [
  // General
  section('general-new-threads', 'general', 'New threads', 'default agent default permissions permission mode use a worktree for new threads branch folder'),
  section('general-worktrees', 'general', 'Worktrees', 'remove eligible archived worktrees cleanup clean merged archive'),
  section('general-threads', 'general', 'Threads', 'generate thread titles names older inactive tell agents about koko ask before closing close confirmation quit'),
  section('source-control', 'general', 'Source control', 'writing style commit message pull request conventional commits custom instructions git'),
  section('files', 'general', 'Files', 'open files in editor wrap lines file tabs'),
  section('notes', 'general', 'Notes', 'global notes shared separate environments'),
  section('preview', 'general', 'Preview', 'allowed folders preview folders pages outside projects'),
  // Appearance
  section('theme', 'appearance', 'Theme', 'light dark system appearance color scheme'),
  section('window-material', 'appearance', 'Window material', 'dark theme light theme contrast window translucent glass solid opacity blur sidebar content surface backdrop clear mica acrylic advanced reset'),
  section('color-theme', 'appearance', 'Color theme', 'palette preset custom theme koko lime catppuccin tokyo night dracula gruvbox nord rose pine import export share code'),
  section('background-canvas', 'appearance', 'Background', 'wallpaper custom background gradient image live animated aurora mesh liquid nebula horizon reactive blur tint scrim'),
  section('icons', 'appearance', 'Icons', 'icon set use animation motion line koko duotone current hugeicons duo solid bauhaus anime kawaii kubai clay glyphs'),
  section('size', 'appearance', 'Size', 'interface size zoom scale text bigger smaller'),
  section('motion', 'appearance', 'Motion', 'panel animation duration reduce motion instant'),
  section('composer-style', 'appearance', 'Composer style', 'composer shape chat input attached flat legacy'),
  section('transcript', 'appearance', 'Transcript', 'tool calls density hide successful failed event lines wavy model changes new session rewind'),
  section('reading', 'appearance', 'Reading', 'typeset math latex formulas'),

  section('privacy', 'appearance', 'Privacy', 'mask sensitive details hide secrets keys tokens emails pairing code share screen record privacy'),
  section('editor', 'appearance', 'Editor', 'autosave delay save file typing'),
  section('diffs', 'appearance', 'Diffs', 'default layout unified split side by side diff layout'),
  section('panels', 'appearance', 'Panels', 'open panels as work finishes proactive dock share panel width across threads right sidebar resize'),
  // Notifications
  section('agent-activity', 'notifications', 'Agent activity', 'show agent notifications badge count spoken status screen reader window title finishes fails input alerts sound'),
  section('terminal-activity', 'notifications', 'Terminal', 'show terminal notifications command finishes fails program exits output stops alerts'),
  section('pull-requests', 'notifications', 'Pull requests', 'follow new pull requests auto follow checks review conflicts merge updates'),
  section('system-notifications', 'notifications', 'System notifications', 'notification access permission enable send test'),
  // Keyboard
  section('keyboard-shortcuts', 'keyboard', 'Shortcuts', 'keyboard shortcuts keybindings hotkeys record rebind unassign reset chord quote selection save selection side chat toggle read unread unassigned next tab previous tab rename next area previous area focus'),
  section('keyboard-builtins', 'keyboard', 'Built-in shortcuts', 'keyboard shortcuts reference cheatsheet built-in fixed chords'),
  // Memory
  section('memory-project', 'memory', 'Project memory', 'experimental beta learn agents project rules decisions fixes shared remember'),
  section('memory-scope', 'memory', 'Whose memories', 'pals about you saved memories remember forget scope pal memory'),
  section('memory-entries', 'memory', 'Saved memories', 'search edit delete memory entries preferences projects references feedback'),
  // Agent providers
  section('agent-updates', 'agents', 'Updates', 'update harnesses automatically harness new version daemon automatically check for updates'),
  section('omp-profiles', 'agents', 'OMP profiles', 'default profile project overrides profile name'),
  section('delegation', 'agents', 'Delegation', 'active agents per thread coordinator delegation depth rotation budget limit'),
  section('compaction', 'agents', 'Compaction', 'compact auto-compact auto compact idle cache threshold context summarize background labs auto-compact at'),
  section('questions', 'agents', 'Questions', 'ask deadline let agents answer longest wait default answer'),
  section('coordinator-defaults', 'agents', 'Coordinator defaults', 'orchestration autonomy workspace push models roles defaults'),
  section('coordinator-tools', 'agents', 'Tools the Coordinator may use', 'coordinator mcp servers tools allowed'),
  section('installed-agents', 'agents', 'Installed agents', 'harness install providers binary version check for updates agents claude codex opencode pi omp grok cursor antigravity muse not installed'),
  section('image-support', 'agents', 'Image support', 'image images vision text-only attachments model can see pictures declare support'),
  section('audio-support', 'agents', 'Audio support', 'audio recording voice note attachments model can hear declare support'),
  section('acp-agents', 'agents', 'More agents', 'browse catalog agents you can add acp registry agent client protocol add agents local command api key goose gemini'),
  section('antigravity', 'agents', 'Antigravity', 'antigravity sign in login account'),
  section('muse', 'agents', 'Muse Code', 'muse meta api key billing'),
  // Tools
  section('tools-gateway', 'tools', 'MCP gateway', 'mcp gateway offer servers to agents turn on off'),
  section('tools-servers', 'tools', 'Servers', 'mcp servers add server command address token secret header environment remove scope projects agents'),
  section('tools-found', 'tools', 'Found in your agents’ settings', 'mcp servers found claude code codex opencode import add existing config'),
  // Skills and plugins
  section('skills-machines', 'skills', 'Machines', 'skills machines copy sync different missing'),
  section('skills-list', 'skills', 'Skills', 'skill.md copy sync replace missing different'),
  section('skill-folders', 'skills', 'Skill folders', 'folders agents read skill directories paths claude codex cursor opencode pi omp'),
  section('plugins-machines', 'plugins', 'Machines', 'plugins machines copy sync missing different'),
  section('plugins-sources', 'plugins', 'Plugins and sources', 'plugins packages marketplaces extensions sources install'),
  section('plugins-copies', 'plugins', 'Recent copies', 'copied plugins jobs history'),
  // Projects
  section('project-list', 'projects', 'Projects', 'repositories multiple repo group folders extra folders roots task prefix space worktrees settle auto-settle inactive idle archive stop dev server port process clean build output target node_modules coordinator overrides'),
  section('project-defaults-worktrees', 'projects', 'Worktrees', 'global project defaults worktree new threads fetch base branch cleanup archived'),
  section('project-defaults-threads', 'projects', 'Settling and archiving', 'global project defaults auto-settle inactive threads archive settled'),
  section('project-defaults-source', 'projects', 'Source control and memory', 'global project defaults commit message pull request writing style project memory remember'),
  // Computer use
  section('computer-access', 'computer', 'Access', 'cursor keyboard agent cursor ask first apps allowed without asking permission'),
  section('computer-setup', 'computer', 'Setup', 'driver accessibility screen recording display session install cuadriver agent-desktop'),
  section('app-notes', 'computer', 'App notes', 'notes per app computer use'),
  // Browser use
  section('browser-access', 'browser', 'Access', 'agents browser web pages chrome permission'),
  section('browser-sites', 'browser', 'Sites', 'allowed blocked websites domains'),
  // Machines
  section('your-network', 'machines', 'Your network', 'network tailscale tailnet find each other keep network data check doctor reachable'),
  section('saved-machines', 'machines', 'Saved machines', 'saved remote machines remove'),
  section('machines-list', 'machines', 'Machines', 'machines status version pause remove glyph rename'),
  section('this-machine', 'machines', 'This machine', 'share clipboard automatically clipboard sync'),
  section('machines-background-sync', 'machines', 'Background sync', 'other computers full light connected projects chats terminal alerts sync'),
  section('machines-new-threads', 'machines', 'New threads', 'balance across machines load balance new threads'),
  section('name-your-machines', 'machines', 'Name your machines', 'machine names glyphs rename'),
  section('connect-machines', 'machines', 'Connect your other machines', 'connect setup discover other machines check again'),
  section('found-on-tailnet', 'machines', 'Computers found on Tailscale', 'tailscale found add machines tailnet'),
  section('add-by-code', 'machines', 'Add by code', 'add machine pair code ssh address show a code join'),
  section('outbox', 'machines', 'Outbox', 'waiting queued messages sync pending'),
  section('machine-updates', 'machines', 'Updates', 'update all machines version follow updates'),
  // Paired devices
  section('paired-devices', 'devices', 'Pair a device', 'phone pair qr code ipad iphone android invitation devices paired revoke'),
  // Remote control
  section('remote-access', 'remote', 'Access', 'remote control desktop screen share see use this computer mouse keyboard watch only vnc rdp tailscale network permissions'),
  section('remote-devices', 'remote', 'Devices', 'remote control allowed devices always allow ask again forget'),
  section('remote-history', 'remote', 'Recent connections', 'remote control history who connected visits'),
  // Background activity
  section('background', 'background', 'Background', 'idle agents terminals power memory warm shells daemon battery keep awake sleep save power release idle'),
  // Storage
  section('storage', 'storage', 'Storage', 'disk space database size vacuum compact images files reclaim'),
  section('storage-worktrees', 'storage', 'Worktrees', 'worktrees checkouts disk space free up remove clean branches'),
  section('terminal-history', 'storage', 'Terminal command history', 'recorded commands terminal history clear'),
  // About
  section('about-app', 'about', 'About', 'app version update track daemon protocol host data folder'),
  section('command-line', 'about', 'Command line', 'cli path terminal command install koko command'),
  section('release-history', 'about', 'Release history', 'whats new what\'s new changelog version notes releases history'),
] as const satisfies readonly SettingsSectionEntry[]

export type SettingsSectionId = typeof SETTINGS_SECTIONS[number]['id']

export interface SettingsTabEntry {
  id: SettingsTabId
  label: string
  description: string
  keywords: string
}

export interface SettingsControlEntry {
  /** Stable landing target, carried by the row's `searchId`. */
  id: string
  tab: SettingsTabId
  /** The section holding the control; also the fallback landing when the row is hidden. */
  section: SettingsSectionId
  title: string
  /** Description, option labels, aliases, and former names, space separated. */
  keywords: string
}

const control = (id: string, tab: SettingsTabId, section: SettingsSectionId, title: string, keywords: string): SettingsControlEntry => ({ id, tab, section, title, keywords })

/**
 * Per-control search entries: a query for one control, one of its options, or
 * a former name lands on the row itself (scroll, tint, focus), not the section
 * top. Adding a control means giving its row a `searchId` and an entry here
 * with the same title; the tests scan the source both ways, so an entry can
 * never aim at a missing row, a row can never lack an entry, and the shown
 * title and the searched title cannot drift apart. Rows that stay unindexed
 * (dynamic or scoped lists landing on their section) are pinned per file in
 * the test, so a new unindexed row fails until it is indexed or the pin is
 * raised on purpose. A conditionally hidden row falls back to its section.
 */
export const SETTINGS_CONTROLS: readonly SettingsControlEntry[] = [
  control('default-agent', 'general', 'general-new-threads', 'Default agent', 'new thread project agent provider'),
  control('default-permissions', 'general', 'general-new-threads', 'Default permissions', 'permission mode supervised accept edits automatic full access ask before acting'),
  control('worktree-default', 'general', 'general-new-threads', 'Use a worktree for new threads', 'branch folder isolated checkout'),
  control('fetch-base-branch', 'general', 'general-worktrees', 'Fetch the base branch for new worktrees', 'remote newest commit behind'),
  control('archived-worktree-cleanup', 'general', 'general-worktrees', 'Remove eligible archived worktrees', 'cleanup clean merged archive automatic'),
  control('generate-titles', 'general', 'general-threads', 'Generate thread titles', 'names first message rename'),
  control('title-agent', 'general', 'general-threads', 'Title agent', 'thread agent recaps summaries'),
  control('auto-settle', 'general', 'general-threads', 'Auto-settle inactive threads', 'settled group older inactive idle automatic'),
  control('archive-settled', 'general', 'general-threads', 'Archive settled threads', 'archive settled automatic cleanup old threads'),
  control('tell-agents', 'general', 'general-threads', 'Tell agents about Koko', 'guide sessions images notes tasks'),
  control('ask-before-closing', 'general', 'general-threads', 'Ask before closing while threads work', 'quit confirmation close window stop agents'),
  control('wrap-lines', 'general', 'files', 'Wrap lines', 'file tabs editor sideways scroll soft wrap'),
  control('project-folders', 'projects', 'project-list', 'Extra folders and projects', 'multiple repo multi-repo additional folders roots attach read only read write'),
  control('project-worktree-default', 'projects', 'project-list', 'Use a worktree for new threads', 'project worktree default override always never global'),
  control('project-worktree-seed', 'projects', 'project-list', 'Seed worktree dependencies', 'worktree seed lockfile dependencies node_modules'),
  control('project-brief-all-threads', 'projects', 'project-list', 'Include brief and notes in all threads', 'project brief notes index session start'),
  control('project-auto-settle', 'projects', 'project-list', 'Auto-settle inactive threads', 'project settle inactive idle older general setting override'),
  control('project-global-worktree-default', 'projects', 'project-defaults-worktrees', 'Use a worktree for new threads', 'global project default worktree branch folder'),
  control('interface-size', 'appearance', 'size', 'Interface size', 'zoom scale text bigger smaller actual size'),
  control('panel-animation', 'appearance', 'motion', 'Panel animation', 'duration sidebar dock sheets instant reduce motion'),
  control('translucent-composer', 'appearance', 'composer-style', 'Translucent composer', 'blur messages scroll behind input controls glass'),
  control('tool-calls-density', 'appearance', 'transcript', 'Tool calls', 'density hide successful failed compact detailed'),
  control('event-lines', 'appearance', 'transcript', 'Event lines', 'wavy lines between turns model permission changes new session rewind important none density'),
  control('own-message-color', 'appearance', 'transcript', 'Your message color', 'bubble own message tint color preset custom theme'),
  control('typeset-math', 'appearance', 'reading', 'Typeset math', 'latex tex formulas render source'),
  control('open-last-message', 'appearance', 'reading', 'Open at your last message', 'thread start long reply scroll position'),
  control('mask-sensitive', 'appearance', 'privacy', 'Mask sensitive details', 'hide secrets detected keys tokens emails pairing codes share record screen privacy'),
  control('open-panels', 'appearance', 'panels', 'Open panels as work finishes', 'changes pull request tab dock proactive subagent'),
  control('shared-panel-width', 'appearance', 'panels', 'Share panel width across threads', 'right panel width dock sidebar resize shared every thread window'),
  control('autosave', 'appearance', 'editor', 'Autosave', 'save file typing editor automatic'),
  control('autosave-delay', 'appearance', 'editor', 'Delay', 'autosave pause typing writes milliseconds'),
  control('diff-layout', 'appearance', 'diffs', 'Default layout', 'diff unified split side by side'),
  control('background-type', 'appearance', 'background-canvas', 'Backdrop', 'none gradient image live animated wallpaper background'),
  control('background-scope', 'appearance', 'background-canvas', 'Show in', 'sidebar whole window new chat draft background scope'),
  control('background-presets', 'appearance', 'background-canvas', 'Gradient presets', 'koko lime glow obsidian forest dusk mist gradient'),
  control('background-angle', 'appearance', 'background-canvas', 'Angle', 'gradient direction rotation degrees'),
  control('background-colors', 'appearance', 'background-canvas', 'Colors', 'gradient stops start end custom hex'),
  control('background-image', 'appearance', 'background-canvas', 'Image', 'wallpaper photo custom picture png jpeg webp svg'),
  control('background-image-fit', 'appearance', 'background-canvas', 'Image fit', 'cover contain stretch scale wallpaper'),
  control('background-live-preset', 'appearance', 'background-canvas', 'Live effect', 'aurora mesh liquid ink nebula warm horizon living workbench animated'),
  control('background-live-speed', 'appearance', 'background-canvas', 'Motion speed', 'live animation speed rate'),
  control('background-live-intensity', 'appearance', 'background-canvas', 'Intensity', 'live color glow strength'),
  control('background-live-reactive', 'appearance', 'background-canvas', 'React to agents', 'living workbench agent running approval amber pulse'),
  control('background-live-pause', 'appearance', 'background-canvas', 'Pause in background', 'unfocused battery power save pause animation'),
  control('background-blur', 'appearance', 'background-canvas', 'Backdrop blur', 'soften blur wallpaper live background'),
  control('background-scrim', 'appearance', 'background-canvas', 'Readability tint', 'scrim overlay dim contrast readability background'),
  control('agent-notifications', 'notifications', 'agent-activity', 'Show agent notifications', 'finishes fails input alerts'),
  control('notifications-needs-you', 'notifications', 'agent-activity', 'Only when a thread needs you', 'skip finished turns approvals questions failures quiet done'),
  control('badge-count', 'notifications', 'agent-activity', 'Show badge count', 'dock badge unread count'),
  control('spoken-status', 'notifications', 'agent-activity', 'Spoken status', 'screen reader voiceover talkback accessibility announcements spoken status messages steps'),
  control('window-title-status', 'notifications', 'agent-activity', 'Status in window title', 'window title taskbar task switcher screen share working needs approval needs your input prefix'),
  control('skipped-shortcuts', 'keyboard', 'keyboard-shortcuts', 'Some saved shortcuts were skipped', 'keyboard shortcuts config file malformed invalid entries open config dismiss warning'),
  control('auto-follow-pulls', 'notifications', 'pull-requests', 'Follow new pull requests', 'auto follow opened thread checks review conflicts merge updates'),
  control('pull-quiet-hours', 'notifications', 'pull-requests', 'Quiet hours', 'quiet hours night pause pull request notices checks reviews comments conflicts ready merged closed'),
  control('pull-quiet-from', 'notifications', 'pull-requests', 'Quiet from', 'quiet hours start night pull request notices'),
  control('pull-quiet-until', 'notifications', 'pull-requests', 'Quiet until', 'quiet hours end morning pull request notices'),
  control('harness-updates', 'agents', 'agent-updates', 'Update harnesses automatically', 'daily install agent update'),
  control('harness-version-notice', 'agents', 'agent-updates', 'Show when a harness has a new version', 'release feed check versions'),
  control('remote-enabled', 'remote', 'remote-access', 'Let your devices control this computer', 'remote control desktop screen mouse keyboard phone share vnc rdp teamviewer'),
  control('remote-watch-only', 'remote', 'remote-access', 'Only let them watch', 'remote control view only screen share no mouse keyboard'),
  control('remote-open-routes', 'remote', 'remote-access', 'Allow less private connections', 'remote control local network lan public relay tailscale encrypted'),
  control('update-track', 'about', 'about-app', 'Update track', 'dev stable channel beta early'),
  control('setup-again', 'about', 'about-app', 'Setup Again', 'onboarding welcome walkthrough restart setup first run'),
  control('clean-on-settle', 'projects', 'project-list', 'Clean build output when it settles', 'clean build output settle settled target node_modules folders disk space'),
  control('prewarm-new-chats', 'background', 'background', 'Prewarm new chats', 'prewarm first turn draft warm start session composing faster send'),
  control('project-memory-enabled', 'memory', 'memory-project', 'Remember what agents learn', 'experimental beta project memory shared agents rules decisions fixes'),
  control('browser-enabled', 'browser', 'browser-access', 'Let agents use a browser', 'web browsing open pages click type'),
  control('browser-install', 'browser', 'browser-access', 'Browser', 'chrome for testing headless download install version'),
  control('browser-asks', 'browser', 'browser-access', 'When agents ask first', 'browser permission approve sign in payment'),
  control('browser-allowed', 'browser', 'browser-sites', 'Sites allowed without asking', 'always allow website domain'),
  control('browser-blocked', 'browser', 'browser-sites', 'Blocked sites', 'block website domain never'),
]

export type SettingsControlId = typeof SETTINGS_CONTROLS[number]['id']

export type SettingsSearchResult =
  | { kind: 'tab'; tab: SettingsTabId; tabLabel: string }
  | { kind: 'section'; tab: SettingsTabId; tabLabel: string; section: SettingsSectionId; title: string }
  | { kind: 'control'; tab: SettingsTabId; tabLabel: string; section: SettingsSectionId; sectionTitle: string; control: string; title: string }

/** How many results the sidebar lists; Enter always picks the first. */
export const SETTINGS_RESULT_LIMIT = 16

/**
 * Rank tabs and their sections for `query`. An exact tab name wins (typing
 * "Machines" opens the tab), then an exact section heading, then a heading
 * the query starts, a heading containing it, a keyword or former-name alias,
 * and finally a tab description. A heading match puts its tab first (typing
 * "agent" means Agent providers); a keyword match puts the section first, so
 * it lands on the section that holds the control, not the whole tab.
 */
export function searchSettings(query: string, tabs: readonly SettingsTabEntry[]): SettingsSearchResult[] {
  const prepared = prepareSearchQuery(query)
  if (!prepared.folded) return []
  const tabById = new Map(tabs.map((tab) => [tab.id, tab]))
  const scored: { result: SettingsSearchResult; score: number; group: number; order: number }[] = []
  const matches = (text: string) => matchSearchText(prepareSearchText(text), prepared) !== null
  const tier = (heading: string, keywords: string, description = '') => {
    const folded = foldSearchText(heading)
    if (folded === prepared.folded) return 1
    if (folded.startsWith(prepared.folded)) return 2
    if (matches(heading)) return 3
    if (matches(keywords)) return 4
    if (description && matches(description)) return 5
    return -1
  }
  SETTINGS_CONTROLS.forEach((entry, order) => {
    const score = tier(entry.title, entry.keywords)
    const tab = tabById.get(entry.tab)
    const section = SETTINGS_SECTIONS.find((item) => item.id === entry.section)
    if (score >= 0 && tab && section) scored.push({ result: { kind: 'control', tab: entry.tab, tabLabel: tab.label, section: entry.section, sectionTitle: section.title, control: entry.id, title: entry.title }, score, group: 0, order: order - SETTINGS_CONTROLS.length })
  })
  SETTINGS_SECTIONS.forEach((entry, order) => {
    const score = tier(entry.title, entry.keywords)
    const tab = tabById.get(entry.tab)
    if (score >= 0 && tab) scored.push({ result: { kind: 'section', tab: entry.tab, tabLabel: tab.label, section: entry.id, title: entry.title }, score, group: score <= 3 ? 1 : 0, order })
  })
  tabs.forEach((tab, order) => {
    let score = tier(tab.label, tab.keywords, tab.description)
    if (foldSearchText(tab.label) === prepared.folded) score = 0
    if (score >= 0) scored.push({ result: { kind: 'tab', tab: tab.id, tabLabel: tab.label }, score, group: score <= 3 ? 0 : 1, order })
  })
  return scored
    .sort((a, b) => a.score - b.score || a.group - b.group || a.order - b.order)
    .slice(0, SETTINGS_RESULT_LIMIT)
    .map((entry) => entry.result)
}

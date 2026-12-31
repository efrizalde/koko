// Settings search (#444): a keyword or former name lands on its section, an
// exact tab name still opens the tab, and every indexed section id exists on
// a real `<Section>` so a result can never aim at nothing.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { searchSettings, SETTINGS_CONTROLS, SETTINGS_SECTIONS, type SettingsTabEntry } from './sections.ts'
import { appearancePageFor, type AppearancePage } from './appearancePages.ts'
import { aimAt, land, landControl, pendingControl, pendingSection } from './anchor.ts'

// The tab labels and descriptions as `SettingsScreen` shows them; keywords
// there are tab-level only now that section words live in the index.
const TABS: SettingsTabEntry[] = [
  { id: 'general', label: 'General', description: 'Defaults for new threads and workspace behavior.', keywords: 'defaults workspace behavior' },
  { id: 'appearance', label: 'Appearance', description: 'Make Koko feel at home on your desktop.', keywords: 'look feel' },
  { id: 'notifications', label: 'Notifications', description: 'Choose when Koko gets your attention.', keywords: '' },
  { id: 'keyboard', label: 'Keyboard', description: 'Record, unassign, and reset keyboard shortcuts.', keywords: 'shortcuts keybindings hotkeys' },
  { id: 'memory', label: 'Memory', description: 'What your Pals and agents saved about you and your work.', keywords: 'pals remember forget saved memories about you' },
  { id: 'agents', label: 'Agent providers', description: 'Manage the coding agents on your connected machine.', keywords: 'providers' },
  { id: 'accounts', label: 'Accounts', description: '', keywords: 'login sign in out email plan' },
  { id: 'integrations', label: 'Integrations', description: 'Plugins and connectors for your agents.', keywords: 'tools mcp skills authentication' },
  { id: 'tools', label: 'Tools', description: 'MCP servers set up once on this machine and offered to the threads you choose.', keywords: 'mcp gateway servers connectors' },
  { id: 'skills', label: 'Skills', description: 'Your skills on every machine.', keywords: '' },
  { id: 'plugins', label: 'Plugins', description: 'Your agents’ plugins and marketplaces across machines.', keywords: '' },
  { id: 'projects', label: 'Projects', description: 'What happens when a project’s threads settle.', keywords: '' },
  { id: 'computer', label: 'Computer use', description: 'Let agents read and use apps on your computer.', keywords: '' },
  { id: 'browser', label: 'Browser use', description: 'Let agents open and use web pages.', keywords: '' },
  { id: 'machines', label: 'Machines', description: 'Your network: the machines you code on.', keywords: '' },
  { id: 'devices', label: 'Paired devices', description: 'Phones and other devices that reach all your machines.', keywords: '' },
  { id: 'remote', label: 'Remote control', description: 'See and use this computer’s screen from your other devices.', keywords: 'desktop vnc rdp share' },
  { id: 'background', label: 'Background activity', description: 'Manage idle agents, terminals, and power use.', keywords: 'activity' },
  { id: 'storage', label: 'Storage', description: 'The space Koko’s threads and files use.', keywords: '' },
  { id: 'about', label: 'About', description: 'App version, updates, and connected machine.', keywords: '' },
]

const top = (query: string) => searchSettings(query, TABS)[0]

describe('searchSettings', () => {
  test('a section keyword lands on that section, naming its tab', () => {
    expect(top('keep awake')).toEqual({ kind: 'section', tab: 'background', tabLabel: 'Background activity', section: 'background', title: 'Background' })
    expect(top('wrap lines')).toMatchObject({ kind: 'control', tab: 'general', section: 'files', control: 'wrap-lines' })
    expect(top('composer shape')).toMatchObject({ kind: 'section', tab: 'appearance', section: 'composer-style' })
    expect(top('theme')).toMatchObject({ kind: 'section', tab: 'appearance', section: 'theme' })
    expect(top('worktree')).toMatchObject({ kind: 'section', tab: 'general', section: 'general-worktrees' })
    expect(top('unassigned')).toMatchObject({ kind: 'section', tab: 'keyboard', section: 'keyboard-shortcuts' })
  })

  test('a former name lands on the setting’s new home', () => {
    expect(top('orchestration')).toMatchObject({ kind: 'section', tab: 'agents', section: 'coordinator-defaults' })
    expect(top('auto compact')).toMatchObject({ kind: 'section', tab: 'agents', section: 'compaction' })
    expect(top('harness')).toMatchObject({ kind: 'control', tab: 'agents', control: 'harness-updates' })
  })

  test('an exact tab name opens the tab, ahead of same-named sections', () => {
    expect(top('machines')).toEqual({ kind: 'tab', tab: 'machines', tabLabel: 'Machines' })
    expect(top('general')).toEqual({ kind: 'tab', tab: 'general', tabLabel: 'General' })
    expect(top('storage')).toEqual({ kind: 'tab', tab: 'storage', tabLabel: 'Storage' })
  })

  test('a heading the query starts puts its tab first', () => {
    expect(top('agent')).toMatchObject({ kind: 'tab', tab: 'agents' })
  })

  test('no match is an empty result, for the clear-search state', () => {
    expect(searchSettings('zzzz', TABS)).toEqual([])
    expect(searchSettings('  ', TABS)).toEqual([])
  })

  test('section ids are unique and every tab is real', () => {
    const ids = SETTINGS_SECTIONS.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const entry of SETTINGS_SECTIONS) expect(TABS.some((tab) => tab.id === entry.tab)).toBe(true)
  })

  test('a control title, option, or alias lands on the control row', () => {
    expect(top('Interface size')).toMatchObject({ kind: 'control', control: 'interface-size', section: 'size', tab: 'appearance' })
    expect(top('side by side')).toMatchObject({ kind: 'control', control: 'diff-layout' })
    expect(top('zoom')).toMatchObject({ kind: 'control', control: 'interface-size' })
    expect(top('full access')).toMatchObject({ kind: 'control', control: 'default-permissions' })
    expect(top('share panel width')).toMatchObject({ kind: 'control', control: 'shared-panel-width', section: 'panels', tab: 'appearance' })
    expect(top('right panel width')).toMatchObject({ kind: 'control', control: 'shared-panel-width' })
  })

  test('every control entry is on a row in the source, in a real section', () => {
    let source = ''
    for (const name of readdirSync(import.meta.dir)) {
      if (name.endsWith('.tsx') && !name.includes('.fixture.') && !name.includes('.test.')) {
        source += readFileSync(path.join(import.meta.dir, name), 'utf8')
      }
    }
    const ids = SETTINGS_CONTROLS.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const entry of SETTINGS_CONTROLS) {
      expect(source.includes(`searchId="${entry.id}"`), entry.id).toBe(true)
      const section = SETTINGS_SECTIONS.find((item) => item.id === entry.section)
      expect(section?.tab, entry.id).toBe(entry.tab)
    }
  })

  test('every indexed id is on a section in the source', () => {
    const roots = ['.', '../plugins', '../skills', '../machines', '../platform']
    let source = ''
    for (const root of roots) {
      for (const name of readdirSync(path.join(import.meta.dir, root))) {
        if (name.endsWith('.tsx') && !name.includes('.fixture.') && !name.includes('.test.')) {
          source += readFileSync(path.join(import.meta.dir, root, name), 'utf8')
        }
      }
    }
    for (const entry of SETTINGS_SECTIONS) {
      const present = source.includes(`id="${entry.id}"`) || source.includes(`'${entry.id}'`)
      expect(present, `${entry.id} (${entry.title})`).toBe(true)
    }
  })

  // The guard runs both ways (#863): a row or section added without an index
  // entry fails here, and the title shown on the page must equal the title
  // search shows, so the two cannot drift. Keep `searchId` directly before
  // `title` on a row, and `id` directly before `title` on a section, so this
  // scan can pair them.
  const settingsSources = () => {
    const files = new Map<string, string>()
    for (const name of readdirSync(import.meta.dir)) {
      if (name.endsWith('.tsx') && !name.includes('.fixture.') && !name.includes('.test.')) {
        files.set(name, readFileSync(path.join(import.meta.dir, name), 'utf8'))
      }
    }
    return files
  }

  test('every row searchId has an index entry with the same title', () => {
    const byId = new Map(SETTINGS_CONTROLS.map((entry) => [entry.id, entry]))
    for (const [name, source] of settingsSources()) {
      const rows = [...source.matchAll(/searchId="([^"]+)" title="([^"]+)"/g)]
      expect(rows.length, `${name}: keep searchId directly before a literal title`).toBe(source.split('searchId="').length - 1)
      for (const [, id, title] of rows) {
        expect(byId.get(id)?.title, `${name}: add a SETTINGS_CONTROLS entry for ${id}`).toBe(title)
      }
    }
  })

  test('every section in the source has an index entry with the same title', () => {
    const byId = new Map(SETTINGS_SECTIONS.map((entry) => [entry.id, entry]))
    for (const root of ['.', '../plugins', '../skills', '../machines', '../platform']) {
      for (const name of readdirSync(path.join(import.meta.dir, root))) {
        if (!name.endsWith('.tsx') || name.includes('.fixture.') || name.includes('.test.')) continue
        const source = readFileSync(path.join(import.meta.dir, root, name), 'utf8')
        const sections = [...source.matchAll(/<Section id="([^"]+)" title=(?:"([^"]+)"|\{[^}]+\})/g)]
        expect(sections.length, `${name}: keep id directly before title`).toBe(source.split('<Section id="').length - 1)
        for (const [, id, title] of sections) {
          // A title from a constant cannot be paired here; the entry must still exist.
          if (title) expect(byId.get(id)?.title, `${name}: add a SETTINGS_SECTIONS entry for ${id}`).toBe(title)
          else expect(byId.has(id), `${name}: add a SETTINGS_SECTIONS entry for ${id}`).toBe(true)
        }
      }
    }
  })

  // Rows without a searchId land on their section: dynamic lists, scoped or
  // per-item rows, and rows not yet wired. The count per file is pinned, so
  // adding a control without an index entry fails. Index the new row, or
  // raise the pin in the same change with the reason it stays unindexed.
  // Lower the pin when a row gains a searchId.
  const UNINDEXED_ROWS: Record<string, number> = {
    'About.tsx': 6, 'AcpAgents.tsx': 7, 'Antigravity.tsx': 2, 'ApiKeyRow.tsx': 1, 'Appearance.tsx': 10,
    'Compaction.tsx': 2, 'Computer.tsx': 21, 'Diagnostics.tsx': 4,
    'FactoryReset.tsx': 1, 'HelperHealth.tsx': 1, 'ImageSupport.tsx': 2,
    'InstalledAgents.tsx': 3, 'Keyboard.tsx': 7, 'Machines.tsx': 20, 'Memory.tsx': 1,
    'Notifications.tsx': 3, 'PairedDevices.tsx': 3, 'Projects.tsx': 27, 'RemoteControl.tsx': 10,
    'Storage.tsx': 5, 'StorageWorktrees.tsx': 3, 'Tools.tsx': 6, 'Updates.tsx': 2, 'primary.tsx': 24,
    'secondary.tsx': 4,
  }

  test('a new unindexed row fails until it is indexed or pinned on purpose', () => {
    for (const [name, source] of settingsSources()) {
      const rows = [...source.matchAll(/<Row(?=[\s>])/g)].length
      const indexed = source.split('searchId="').length - 1
      expect(rows - indexed, `${name}: give the new row a searchId and a SETTINGS_CONTROLS entry, or pin it in UNINDEXED_ROWS`).toBe(UNINDEXED_ROWS[name] ?? 0)
    }
  })

  test('rows and sections that lacked entries now land on themselves', () => {
    expect(top('event lines')).toMatchObject({ kind: 'control', control: 'event-lines', section: 'transcript', tab: 'appearance' })
    expect(top('hide secrets')).toMatchObject({ kind: 'control', control: 'mask-sensitive', section: 'privacy', tab: 'appearance' })
    expect(top('background sync')).toMatchObject({ kind: 'section', section: 'machines-background-sync', tab: 'machines' })
    expect(top('terminal notifications')).toMatchObject({ kind: 'section', section: 'terminal-activity', tab: 'notifications' })
    expect(top('extra folders')).toMatchObject({ kind: 'control', control: 'project-folders', section: 'project-list', tab: 'projects' })
    expect(top('seed worktree')).toMatchObject({ kind: 'control', control: 'project-worktree-seed', section: 'project-list', tab: 'projects' })
  })

  test('appearance sections map to their sub-pages and merged window material keywords work', () => {
    expect(top('dark theme')).toMatchObject({ kind: 'section', tab: 'appearance', section: 'window-material' })
    expect(top('light theme')).toMatchObject({ kind: 'section', tab: 'appearance', section: 'window-material' })
    expect(top('translucent composer')).toMatchObject({ kind: 'control', tab: 'appearance', section: 'composer-style', control: 'translucent-composer' })
    const expected: Record<string, AppearancePage> = {
      theme: 'theme',
      'window-material': 'theme',
      'color-theme': 'theme',
      'background-canvas': 'background',
      icons: 'interface',
      size: 'interface',
      motion: 'interface',
      privacy: 'interface',
      'composer-style': 'workspace',
      transcript: 'workspace',
      reading: 'workspace',
      panels: 'workspace',
      editor: 'workspace',
      diffs: 'workspace',
    }
    const appearanceSections = SETTINGS_SECTIONS.filter((entry) => entry.tab === 'appearance')
    expect(appearanceSections.map((entry) => entry.id).sort()).toEqual(Object.keys(expected).sort())
    for (const entry of appearanceSections) {
      expect(appearancePageFor(entry.id), entry.id).toBe(expected[entry.id])
    }
  })
})

describe('landing', () => {
  test('land scrolls and focuses the aimed section once', async () => {
    const calls: string[] = []
    aimAt('compaction')
    expect(pendingSection()).toBe('compaction')
    land('compaction', () => calls.push('scroll'), () => calls.push('focus'))
    expect(calls).toEqual(['scroll'])
    expect(pendingSection()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(calls).toEqual(['scroll', 'focus'])
    // A second landing for the same section does nothing.
    land('compaction', () => calls.push('scroll-again'))
    expect(calls).toEqual(['scroll', 'focus'])
  })

  test('a control lands itself; a hidden control falls back to its section', async () => {
    const calls: string[] = []
    aimAt('size', 'interface-size')
    expect(pendingControl()).toBe('interface-size')
    land('size', () => calls.push('section'))
    landControl('interface-size', () => calls.push('row'), () => calls.push('focus'))
    expect(calls).toEqual(['row'])
    expect(pendingSection()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(calls).toEqual(['row', 'focus'])
    // Hidden row: nothing lands the control, so the section takes it.
    aimAt('size', 'missing-row')
    land('size', () => calls.push('section'))
    expect(calls).toEqual(['row', 'focus'])
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(calls).toEqual(['row', 'focus', 'section'])
    expect(pendingControl()).toBeNull()
  })
})

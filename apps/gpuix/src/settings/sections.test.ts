// Settings search (#444): a keyword or former name lands on its section, an
// exact tab name still opens the tab, and every indexed section id exists on
// a real `<Section>` so a result can never aim at nothing.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { searchSettings, SETTINGS_CONTROLS, SETTINGS_SECTIONS, type SettingsTabEntry } from './sections.ts'
import { aimAt, land, landControl, pendingControl, pendingSection } from './anchor.ts'

// The tab labels and descriptions as `SettingsScreen` shows them; keywords
// there are tab-level only now that section words live in the index.
const TABS: SettingsTabEntry[] = [
  { id: 'general', label: 'General', description: 'Defaults for new threads and workspace behavior.', keywords: 'defaults workspace behavior' },
  { id: 'appearance', label: 'Appearance', description: 'Make Koko feel at home on your desktop.', keywords: 'look feel' },
  { id: 'notifications', label: 'Notifications', description: 'Choose when Koko gets your attention.', keywords: '' },
  { id: 'keyboard', label: 'Keyboard', description: 'Record, unassign, and reset keyboard shortcuts.', keywords: 'shortcuts keybindings hotkeys' },
  { id: 'memory', label: 'Memory', description: 'What your Pals saved about you and your work.', keywords: 'pals remember forget saved memories about you' },
  { id: 'agents', label: 'Agent providers', description: 'Manage the coding agents on your connected machine.', keywords: 'providers' },
  { id: 'accounts', label: 'Accounts', description: '', keywords: 'login sign in out email plan' },
  { id: 'integrations', label: 'Integrations', description: 'Plugins and connectors for your agents.', keywords: 'tools mcp skills authentication' },
  { id: 'tools', label: 'Tools', description: 'MCP servers set up once on this machine and offered to the threads you choose.', keywords: 'mcp gateway servers connectors' },
  { id: 'skills', label: 'Skills', description: 'Your skills on every machine.', keywords: '' },
  { id: 'plugins', label: 'Plugins', description: 'Your agents’ plugins and marketplaces across machines.', keywords: '' },
  { id: 'projects', label: 'Projects', description: 'What happens when a project’s threads settle.', keywords: '' },
  { id: 'computer', label: 'Computer use', description: 'Let agents read and use apps on your computer.', keywords: '' },
  { id: 'machines', label: 'Machines', description: 'Your network: the machines you code on.', keywords: '' },
  { id: 'devices', label: 'Paired devices', description: 'Phones and other devices that reach all your machines.', keywords: '' },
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

import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Duplicate-glyph audit: no single icon looks the same for two distinct
// actions. Every icon-bearing control is inventoried with its action (the
// pinned motion name, else its label) and resolved to the meaning
// it renders; a shape may repeat only for the same action, a state variant
// of it (filled pin), an identity (provider, file type, space mark, tab
// kind) or a status mark, each listed below with its reason. A new shared
// shape fails here instead of shipping.

const SRC = join(import.meta.dir, '..')

function sourceFiles(): string[] {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'gallery') walk(path)
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|verify|fixture)\./.test(entry.name)) files.push(path)
    }
  }
  walk(SRC)
  return files
}

// Registry entries: `key: glyph('meaning-id')` inside an exported object,
// plus standalone `const NAME = glyph('meaning-id')` marks.
function registries(files: string[]) {
  const reg = new Map<string, string>()
  const standalone = new Map<string, Set<string>>()
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(/(?:export )?const (\w+)(?::[^=]+)? = \{/g)) {
      let i = m.index + m[0].length
      let depth = 1
      while (i < text.length && depth) {
        if (text[i] === '{') depth++
        else if (text[i] === '}') depth--
        i++
      }
      const block = text.slice(m.index + m[0].length, i)
      for (const km of block.matchAll(/(?:^|\n)\s*(?:'([^']+)'|(\w+)):\s*(?:glyph|identityGlyph)\('([^']+)'/g)) {
        reg.set(`${m[1]}.${km[1] ?? km[2]}`, km[3]!)
      }
    }
    for (const m of text.matchAll(/^(?:export )?const (\w+) = (?:glyph|identityGlyph)\('([^']+)'/gm)) {
      if (!standalone.has(m[1]!)) standalone.set(m[1]!, new Set())
      standalone.get(m[1]!)!.add(m[2]!)
    }
  }
  return { reg, standalone }
}

function resolve(expr: string, reg: Map<string, string>, standalone: Map<string, Set<string>>): string | undefined {
  const e = expr.trim()
  if (reg.has(e)) return reg.get(e)
  const named = e.match(/^'(\w+)'$/)
  if (named && reg.has(`ICONS.${named[1]}`)) return reg.get(`ICONS.${named[1]}`)
  if (/^\w+$/.test(e) && standalone.get(e)?.size === 1) return [...standalone.get(e)!][0]
  return e.match(/^(?:glyph|identityGlyph)\('([^']+)'\)$/)?.[1]
}

interface Usage { shape: string; action: string; file: string }

function usages(files: string[]): Usage[] {
  const { reg, standalone } = registries(files)
  const out: Usage[] = []
  const push = (expr: string, action: string | undefined, file: string) => {
    if (!action) return
    const refs = expr.match(/\b(?:[A-Z]{1,12}|ICONS)\.\w+/g) ?? [expr]
    for (const ref of refs) {
      const shape = resolve(ref, reg, standalone)
      if (shape) out.push({ shape, action, file: file.slice(SRC.length + 1) })
    }
  }
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    // JSX controls: icon plus motion or label in the same tag.
    for (const m of text.matchAll(/<(IconButton|Button|PickerChip|MenuItem|PickerItem|MenuSub|ChromeIcon|SidebarIconButton)\b/g)) {
      let i = m.index + m[0].length
      let depth = 0
      let quote = ''
      while (i < text.length) {
        const c = text[i]!
        if (quote) { if (c === quote && text[i - 1] !== '\\') quote = '' }
        else if (c === '"' || c === "'" || c === '`') quote = c
        else if (c === '{') depth++
        else if (c === '}') depth--
        else if (c === '>' && depth === 0) break
        i++
      }
      const tag = text.slice(m.index, i)
      if (tag.length > 1600) continue
      const icon = tag.match(/\bicon=\{([^}]+)\}|\bicon="([^"]+)"/)
      if (!icon) continue
      const motion = tag.match(/\bmotion="(\w+)"/)?.[1]
      const label = tag.match(/\blabel="([^"]+)"/)?.[1]
      push(icon[1] ?? `'${icon[2]}'`, motion ?? label, file)
    }
    // Object literals (rail items, dock panels, menu rows): icon with a
    // motion or label in the same object.
    for (const m of text.matchAll(/\{[^{}]{0,400}?\bicon: ([^,}\n]+)[^{}]{0,400}?\}/g)) {
      const motion = m[0].match(/\bmotion: '(\w+)'/)?.[1]
      const label = m[0].match(/\blabel: '([^']+)'/)?.[1]
      if (motion || label) push(m[1]!, motion ?? label, file)
    }
  }
  return out
}

// Shapes that repeat for a reason that is not two distinct actions sharing
// a glyph: same action under two names, a destination and its tab/panel
// identity, a status mark, or a content-type identity. Keyed by shape with
// the action names allowed to share it.
const ALLOWED: Record<string, string[]> = {
  // Review is one action whether it opens the dock panel or the popover.
  'message-square-quote': ['panelReview', 'reviewPull', 'Review'],
  // Destinations keep their identity in the rail, dock panel and tab strip.
  'note-01': ['notes', 'Notes', 'Open Notes'],
  'check-list': ['tasks', 'Tasks', 'Numbered list', 'Open Tasks'],
  'git-pull-request': ['pulls', 'Open pull request…', 'Show PRs and issues'],
  'command-line': ['panelTerminal', 'New terminal', 'New terminal on…', 'Open terminal here', 'Shell', 'Open an agent CLI'],
  'app-window-mac': ['panelBrowser', 'Browser'],
  // Agent browser destination identity in the dock panel and settings row.
  'browser': ['panelAgentBrowser', 'settingsBrowser'],
  'bubble-chat': ['panelSideChat'],
  // Same action, label in one surface and motion name in another.
  'cancel-01': ['closeFind', 'Close find', 'Close', 'Stays open until you stop it'],
  // Reset zoom is one action: Actual size in the View menu, zoomReset in
  // the preview and diagram toolbars. Same search-focus shape everywhere.
  'search-focus': ['actualSize', 'zoomReset'],
  'link-square-02': ['openBrowser', 'Open in browser'],
  'git-branch-plus': ['forkThread', 'Fork thread…'],
  'arrow-data-transfer-horizontal': ['handoff', 'Continue on another machine…'],
  'folder-01': ['addRepository', 'Workspace folder'],
  // Clone from an address: the add-project menu item and its palette command.
  'globe': ['cloneRepository', 'Clone a repository from its address'],
  'git-compare': ['openDiff', 'Changes', 'All changes'],
  'archive-02': ['archive', 'Open'],
  'git-branch': ['branchInfo', 'Open'],
  // Status and identity marks, not actions: alert toast, member alert.
  'alert-02': ['memberAlert', 'Keep here anyway'],
  // File identity in the tab strip and the attach menu.
  'file-01': ['envFile', 'File…'],
  // Clock identity: resume, schedule time field.
  'clock-01': ['resume', 'Time', 'Resume session'],
  // Settings destination identity.
  'settings-01': ['settings', 'Settings'],
  'analytics-01': ['usage'],
  // Palette rows reuse the destination/action glyph they invoke.
  'pencil-edit-02': ['newThread', 'New thread'],
  'square-split-horizontal': ['splitRight', 'Split right'],
  'arrow-left-01': ['back', 'Go back', 'previewBack'],
  'arrow-right-01': ['forward', 'Go forward', 'previewForward'],
  'sun-03': ['Toggle theme'],
  'moon-02': ['Toggle theme', 'snooze'],
  'cancel-circle': ['Close terminal', 'Close active terminal tab'],
  'history': ['recap', 'Recap'],
  'grid-table': ['panelSwarm', 'Swarm'],
  'calendar-setting-01': ['Manage schedule', 'Manage schedules'],
  'sidebar-right': ['toggleDock', 'Toggle right sidebar', 'openChangesTab', 'returnTab'],
  'plus-sign': ['add'],
  'smart-phone-01': ['panelDevices'],
  'note-add': ['newNote', 'New note'],
  'calendar-add-01': ['newTask', 'New task'],
  'git-branch-minus': ['removeWorktree', 'Remove worktree…'],
  'cancel-square': ['closePane', 'Close pane'],
  'mail-01': ['markUnread', 'Mark thread unread'],
  'time-schedule': ['schedules'],
  // Stop discussion uses the same stop glyph as stopping a running turn.
  'stop-filled': ['stop', 'Stop discussion'],
  // Commit keeps the git-commit mark: the Commit menu item, the Git actions
  // trigger that opens that menu, and the pull request timeline commit dot
  // are one action and its status mark. Any other action reusing the shape
  // fails this audit.
  'git-commit': ['Commit…', 'Git actions', 'Commit, push & PR', 'Commit'],
}

// Canonical verb shapes: one contour per verb family (more, close, trash,
// refresh, edit, folder, copy, back, move, external, search, pin, tag).
// Inventing a near-identical variant per motion was the 0.3.0 failure:
// name-distinct, shape-identical at 14px. Same verb, same shape, everywhere.
const CANONICAL = new Set([
  'more', 'more-horizontal', 'cancel-01', 'trash', 'refresh', 'rotate-clockwise', 'edit-03',
  'folder-01', 'folder-library', 'repository', 'copy-01', 'arrow-left-01', 'arrow-up-01', 'arrow-down-01',
  'arrow-up-right-01', 'link-square-02', 'search-01', 'pin', 'pin-filled', 'tag-01',
  'tick-02', 'eye-off', 'check-check', 'notification-03', 'calendar-range', 'task-add-01',
  'list-tree', 'filter', 'filter-add', 'shield-check', 'chevron-up', 'chevron-down',
  'feather', 'check-list', 'add-to-list', 'git-compare', 'git-pull-request', 'git-fork', 'git-branch', 'git-branch-plus', 'tree-01',
  'rewind', 'command-line', 'computer-terminal-01', 'settings-01', 'moon-02', 'plus-sign',
  'minus-sign', 'view', 'unlink-01', 'link-01', 'bookmark-01', 'clock-01', 'laptop',
  'activity-01', 'message-square-check', 'message-square-quote', 'message-add-01', 'chat-add-01', 'arrow-right-01',
  'zoom-in', 'zoom-out', 'maximize-01', 'sidebar-right', 'smart-phone-01', 'cable', 'hard-drive', 'inbox-unread', 'eye', 'preference-horizontal',
])

test('no glyph shape is shared by two distinct desktop actions', () => {
  const all = usages(sourceFiles())
  expect(all.length).toBeGreaterThan(300)
  const byShape = new Map<string, Map<string, Set<string>>>()
  for (const u of all) {
    if (!byShape.has(u.shape)) byShape.set(u.shape, new Map())
    const actions = byShape.get(u.shape)!
    if (!actions.has(u.action)) actions.set(u.action, new Set())
    actions.get(u.action)!.add(u.file)
  }
  const violations: string[] = []
  for (const [shape, actions] of byShape) {
    const names = [...actions.keys()]
    if (names.length < 2) continue
    const allowed = new Set(ALLOWED[shape] ?? [])
    if (CANONICAL.has(shape)) continue
    if (names.every(n => allowed.has(n))) continue
    violations.push(`${shape}: ${names.map(n => `${n} (${[...actions.get(n)!].join(', ')})`).join(' | ')}`)
  }
  expect(violations).toEqual([])
})

test('action glyph duplicates are canonical verb shapes only', () => {
  const text = readFileSync(join(SRC, 'motion', 'actionGlyphs.ts'), 'utf8')
  const entries = [...text.matchAll(/^  (\w+): (?:glyph|identityGlyph)\('([^']+)'\)/gm)]
    .filter(([, key]) => !key!.endsWith('Filled'))
  expect(entries.length).toBeGreaterThan(100)
  const counts = new Map<string, number>()
  for (const [, , shape] of entries) counts.set(shape!, (counts.get(shape!) ?? 0) + 1)
  const dupes = [...counts].filter(([, n]) => n > 1).map(([shape]) => shape)
  expect(dupes.filter((shape) => !CANONICAL.has(shape))).toEqual([])
})

test('thread status states own distinct silhouettes, never coloured dots', () => {
  const glyphs = readFileSync(join(SRC, 'nav', 'glyphs.ts'), 'utf8')
  const shapes = ['statusPending', 'statusFailed', 'statusMonitoring', 'statusUnread'].map((key) => {
    const m = glyphs.match(new RegExp(`${key}: glyph\\('([^']+)'\\)`))
    expect(m).not.toBeNull()
    return m![1]
  })
  expect(new Set(shapes).size).toBe(shapes.length)
  const rows = readFileSync(join(SRC, 'sidebar', 'rows.tsx'), 'utf8')
  const status = rows.slice(rows.indexOf('export function StatusGlyph'), rows.indexOf('/** `DraftMarker`'))
  expect(status).not.toContain('<Dot')
  expect(status).not.toContain('AttentionDot')
})

test('Current glyphs render as duotone silhouettes, not thin outlines', () => {
  const current = readFileSync(join(SRC, 'icons', 'current.ts'), 'utf8')
  expect(current).toContain('opacity 0.34')
  expect(current).toContain('1.18')
})

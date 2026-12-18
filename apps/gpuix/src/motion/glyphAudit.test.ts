import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Duplicate-glyph audit: no single icon looks the same for two distinct
// actions. Every icon-bearing control is inventoried with its action (the
// pinned motion name, else its label) and resolved to the Hugeicons shape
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

// Registry entries: `key: glyph(HugeIcon)` inside an exported object, plus
// standalone `const NAME = glyph(HugeIcon)` marks.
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
      for (const km of block.matchAll(/(?:^|\n)\s*(?:'([^']+)'|(\w+)):\s*(?:glyph|filled)\((\w+Icon)/g)) {
        reg.set(`${m[1]}.${km[1] ?? km[2]}`, km[3]!)
      }
    }
    for (const m of text.matchAll(/^(?:export )?const (\w+) = (?:glyph|filled)\((\w+Icon)/gm)) {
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
  return e.match(/^(?:glyph|filled)\((\w+Icon)\)$/)?.[1]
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
  MessageSquareQuoteIcon: ['panelReview', 'reviewPull', 'Review'],
  // Destinations keep their identity in the rail, dock panel and tab strip.
  Note01Icon: ['notes', 'Notes', 'Open Notes'],
  CheckListIcon: ['tasks', 'Tasks', 'Numbered list', 'Open Tasks'],
  GitPullRequestIcon: ['pulls', 'Open pull request…', 'Show PRs and issues'],
  CommandLineIcon: ['panelTerminal', 'New terminal', 'New terminal on…', 'Open terminal here', 'Shell', 'Open an agent CLI'],
  AppWindowMacIcon: ['panelBrowser', 'Browser'],
  BubbleChatIcon: ['panelSideChat'],
  // Same action, label in one surface and motion name in another.
  Cancel01Icon: ['closeFind', 'Close find', 'Close', 'Stays open until you stop it'],
  LinkSquare02Icon: ['openBrowser', 'Open in browser'],
  GitBranchPlusIcon: ['forkThread', 'Fork thread…'],
  ArrowDataTransferHorizontalIcon: ['handoff', 'Continue on another machine…'],
  Folder01Icon: ['addRepository', 'Workspace folder'],
  GitCompareIcon: ['openDiff', 'Changes', 'All changes'],
  Archive02Icon: ['archive', 'Open'],
  GitBranchIcon: ['branchInfo', 'Open'],
  // Status and identity marks, not actions: alert toast, member alert.
  Alert02Icon: ['memberAlert', 'Keep here anyway'],
  // File identity in the tab strip and the attach menu.
  File01Icon: ['envFile', 'File…'],
  // Clock identity: resume, schedule time field.
  Clock01Icon: ['resume', 'Time', 'Resume session'],
  // Settings destination identity.
  Settings01Icon: ['settings', 'Settings'],
  Analytics01Icon: ['usage'],
  // Palette rows reuse the destination/action glyph they invoke.
  PencilEdit02Icon: ['newThread', 'New thread'],
  SquareSplitHorizontalIcon: ['splitRight', 'Split right'],
  ArrowLeft01Icon: ['back', 'Go back', 'previewBack'],
  ArrowRight01Icon: ['forward', 'Go forward', 'previewForward'],
  Sun03Icon: ['Toggle theme'],
  Moon02Icon: ['Toggle theme', 'snooze'],
  CancelCircleIcon: ['Close terminal', 'Close active terminal tab'],
  HistoryIcon: ['recap', 'Recap'],
  CalendarSetting01Icon: ['Manage schedule', 'Manage schedules'],
  SidebarRightIcon: ['toggleDock', 'Toggle right sidebar', 'returnTab'],
  PlusSignIcon: ['add'],
  SmartPhone01Icon: ['panelDevices'],
  NoteAddIcon: ['newNote', 'New note'],
  CalendarAdd01Icon: ['newTask', 'New task'],
  GitBranchMinusIcon: ['removeWorktree', 'Remove worktree…'],
  CancelSquareIcon: ['closePane', 'Close pane'],
  Mail01Icon: ['markUnread', 'Mark thread unread'],
  TimeScheduleIcon: ['schedules'],
}

// Canonical verb shapes: one contour per verb family (more, close, trash,
// refresh, edit, folder, copy, back, move, external, search, pin, tag).
// Inventing a near-identical variant per motion was the 0.3.0 failure:
// name-distinct, shape-identical at 14px. Same verb, same shape, everywhere.
const CANONICAL = new Set([
  'MoreHorizontalIcon', 'Cancel01Icon', 'TrashIcon', 'RefreshIcon', 'Edit03Icon',
  'Folder01Icon', 'Copy01Icon', 'ArrowLeft02Icon', 'ArrowUp02Icon', 'ArrowDown02Icon',
  'ArrowUpRight01Icon', 'LinkSquare02Icon', 'Search01Icon', 'PinIcon', 'Tag01Icon',
  'Tick02Icon', 'EyeOffIcon', 'CheckCheckIcon', 'Notification03Icon', 'CalendarRangeIcon',
  'ListTreeIcon', 'FilterIcon', 'ShieldCheckIcon', 'ChevronUpIcon', 'ChevronDownIcon',
  'FeatherIcon', 'CheckListIcon', 'GitCompareIcon', 'GitPullRequestIcon', 'Tree01Icon',
  'RewindIcon', 'CommandLineIcon', 'Settings01Icon', 'Moon02Icon', 'PlusSignIcon',
  'MinusSignIcon', 'ViewIcon', 'Unlink01Icon', 'Link01Icon', 'Bookmark01Icon',
  'Activity01Icon', 'MessageSquareCheckIcon', 'GitCommitIcon', 'MessageAdd01Icon', 'ArrowRight02Icon',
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
  const entries = [...text.matchAll(/^  (\w+): (?:glyph|filled)\((\w+Icon)\)/gm)]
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
    const m = glyphs.match(new RegExp(`${key}: glyph\\((\\w+Icon)\\)`))
    expect(m).not.toBeNull()
    return m![1]
  })
  expect(new Set(shapes).size).toBe(shapes.length)
  const rows = readFileSync(join(SRC, 'sidebar', 'rows.tsx'), 'utf8')
  const status = rows.slice(rows.indexOf('export function StatusGlyph'), rows.indexOf('/** `DraftMarker`'))
  expect(status).not.toContain('<Dot')
  expect(status).not.toContain('AttentionDot')
})

test('desktop glyphs render as duotone silhouettes, not thin outlines', () => {
  const icons = readFileSync(join(SRC, 'icons.tsx'), 'utf8')
  expect(icons).toContain('opacity="0.34"')
  expect(icons).toContain('stroke * 1.18')
})

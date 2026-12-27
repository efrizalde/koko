// Sidebar, rail and title-bar glyphs by meaning (`icons/meanings.ts`).
// Pass to `<Icon source={…}>`.
import { glyph, identityGlyph } from '../icons.tsx'

export const N = {
  home: glyph('home-01'),
  note: glyph('feather'),
  /** `ListChecksIcon` = CheckList. */
  tasks: glyph('check-list'),
  schedules: glyph('calendar-range'),
  pullRequest: glyph('git-pull-request'),
  /** `AnalyticsIcon`. */
  usage: glyph('chart-column-increasing'),
  settings: glyph('settings-01'),
  search: glyph('search-01'),
  /** Show current thread: a crosshair on the row, not the search magnifier. */
  revealCurrent: glyph('crosshair'),
  /** Thread goal: a target with its arrow, not the Tasks check-list. */
  goal: glyph('target-02'),
  bell: glyph('notification-03'),
  laptop: glyph('laptop'),
  server: glyph('server-stack-01'),
  globe: glyph('globe-02'),
  /** Agent browser destination: a browser window, not the globe page object. */
  agentBrowser: glyph('browser'),
  /** `NewThreadIcon`: chat bubble with plus. */
  newThread: glyph('chat-add-01'),
  /** `PencilIcon` = Edit03 (draft marker, Rename). */
  pencil: glyph('edit-03'),
  clock: glyph('clock-01'),
  /** Never auto-settle: the automatic cycle switched off. */
  neverSettle: glyph('refresh-cw-off'),
  /** Thread events: an activity pulse, not another clock circle. */
  events: glyph('activity-01'),
  folder: glyph('folder-01',2),
  folderOpen: glyph('folder-open',2),
  /** Add project: a folder with a plus. */
  folderAdd: glyph('folder-add',2),
  /** Migrate a thread to another project: data moving across, not the hand-off arrows. */
  migrate: glyph('arrow-data-transfer-diagonal'),
  /** Group projects (several repositories under one folder): stacked folders. */
  folders: glyph('folders',2),
  /** Group project mark: stacked layers, not another folder. */
  groupMark: glyph('layers-01'),
  /** Resume session: rewind, not another clock circle. */
  resume: glyph('rewind'),
  /** Mark all read: bare double tick, no circle. */
  markAllRead: glyph('check-check'),
  /** One git repository of a group. */
  repo: glyph('repository'),
  /** A missing member, an outside change. */
  alert: glyph('alert-02'),
  /** An instructions file (AGENTS.md, CLAUDE.md). */
  file: glyph('file-02'),
  /** Preview. */
  eye: glyph('eye'),
  /** Opens elsewhere (GitHub, Finder). */
  external: glyph('link-square-02'),
  chevronRight: glyph('chevron-right'),
  chevronDown: glyph('chevron-down'),
  arrowLeft: glyph('arrow-left-01'),
  arrowRight: glyph('arrow-right-01'),
  arrowUp: glyph('arrow-up-01'),
  arrowDown: glyph('arrow-down-01'),
  /** `ArchiveIcon` = Archive02. */
  archive: glyph('archive-02'),
  /** Export a thread as a ZIP. */
  download: glyph('download-04'),
  /** `Trash2Icon` = Delete02 (Delete space). */
  trash: glyph('trash'),
  /** The space editor's image well. */
  imageUpload: glyph('image-upload'),
  pin: glyph('pin'),
  pinFilled: glyph('pin-filled'),
  /** `WorktreeIcon` = GitFork. */
  worktree: glyph('git-fork'),
  branch: glyph('git-branch'),
  /** `UsersIcon` = UserGroup (Create coordinator). */
  users: glyph('user-group'),
  filter: glyph('filter-add'),
  tag: glyph('tag-01'),
  plus: glyph('plus-sign'),
  /** `HandoffIcon`. */
  handoff: glyph('arrow-data-transfer-horizontal'),
  /** `EllipsisIcon`. */
  ellipsis: glyph('more'),
  /** `PanelRightCloseIcon` = SidebarRight. */
  panelRight: glyph('sidebar-right'),
  /** `WindowIcon` = AppWindowMac. */
  window: glyph('app-window-mac'),
  /** `LayoutSidebarIcon` = SidebarLeft01. */
  layoutSidebar: glyph('sidebar-left-01'),
  /** Split right / Open to the right: the `square-split-horizontal` meaning draws the vertical divider (a left | right split). */
  splitRight: glyph('square-split-horizontal'),
  /** Split down / Open below: `SquareSplitVertical` draws the horizontal divider. */
  splitDown: glyph('square-split-vertical'),
  /** `BackToParentIcon` = ArrowTurnBackward. */
  backToParent: glyph('arrow-turn-backward'),
  stop: glyph('stop-filled'),
  copy: glyph('copy-01'),
  check: glyph('tick-02'),
  x: identityGlyph('cancel-01'),
  /** `Columns2Icon` = LayoutTwoColumn. */
  columns: glyph('layout-two-column'),
  command: glyph('command'),
  info: glyph('information-circle'),
  refresh: glyph('rotate-clockwise'),
  loader: glyph('loading-03'),
  circleCheck: glyph('checkmark-circle-02'),
  sun: glyph('sun-03'),
  moon: glyph('moon-02'),
  /** Wake a snoozed thread: an alarm clock, not the notifications bell. */
  wake: glyph('alarm-clock'),
  /** Mark unread: closed mail, not the open mail envelope. */
  markUnread: glyph('inbox-unread'),
  /** Activity view: a pulse line, not the resume clock. */
  activity: glyph('activity-01'),
  /** Recap: history, not the clock. */
  recap: glyph('history'),
  /** Find in thread: a searched file, not the palette magnifier. */
  find: glyph('file-search'),
  /** Agent settings: a robot, not the app gear or a brain. */
  agentSettings: glyph('robot-01'),
  /** Remove project: a folder leaving, not archive. */
  removeProject: glyph('folder-remove',2),
  /** Fork to another machine: a laptop arriving. */
  forkMachine: glyph('laptop-add'),
  /** Continue on another machine: laptops in sync. */
  continueMachine: glyph('laptop-phone-sync'),
  /** Projects view: a folder library, not the add-group stack. */
  projectsView: glyph('folder-library',2),
  /** A mention of you: a notification bubble, not the bell. */
  mention: glyph('notification-bubble'),
  /** Dismiss mentions: double check, not an award badge. */
  dismissMentions: glyph('check-check'),
  /** Custom snooze: a calendar clock, not the resume clock. */
  snoozeCustom: glyph('calendar-clock'),
  /** Fork a thread: a branch sprouting, not the worktree fork. */
  forkThread: glyph('git-branch-plus'),
  /** Thread status shapes: each state owns a silhouette, never a coloured dot. */
  statusPending: glyph('hourglass'),
  statusFailed: glyph('octagon-x'),
  statusMonitoring: glyph('radar-02'),
  statusUnread: glyph('inbox-unread'),
  /** Onboarding terminal login: code brackets, not the command palette mark. */
  terminalLogin: glyph('terminal'),
  /** Onboarding tell agents about Koko: a square info mark, not the agent robot. */
  tellAgents: glyph('information-square'),
  /** Onboarding auto-update agent CLIs: a package, not the export download. */
  autoUpdateClis: glyph('package'),
  zoomIn: glyph('zoom-in'),
  zoomOut: glyph('zoom-out'),
  actualSize: glyph('search-focus'),
} as const

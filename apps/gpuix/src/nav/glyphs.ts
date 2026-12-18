// Sidebar, rail and title-bar glyphs: the same Hugeicons the desktop maps in
// `lib/kit/icons.tsx` (names in the comments), at the kit stroke (2.25; folders
// 2). Pass to `<Icon source={…}>`.
import {
  Activity01Icon,
  AlarmClockIcon,
  AppWindowMacIcon,
  Archive02Icon,
  BotIcon,
  CalendarClockIcon,
  FileSearchIcon,
  FolderLibraryIcon,
  FolderRemoveIcon,
  HistoryIcon,
  LaptopAddIcon,
  LaptopPhoneSyncIcon,
  Mail01Icon,
  NotificationBubbleIcon,
  TickDouble01Icon,
  ArrowDataTransferHorizontalIcon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  Download04Icon,
  ImageUploadIcon,
  CheckListIcon,
  CheckmarkCircle02Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  Clock01Icon,
  CommandIcon,
  Copy01Icon,
  Edit03Icon,
  FilterIcon,
  Folder01Icon,
  FolderAddIcon,
  FoldersIcon,
  RepositoryIcon,
  Alert02Icon,
  File02Icon,
  LinkSquare02Icon,
  FolderOpenIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  GitPullRequestIcon,
  Globe02Icon,
  Home01Icon,
  InformationCircleIcon,
  LaptopIcon,
  Loading03Icon,
  Moon02Icon,
  MoreHorizontalIcon,
  Notification03Icon,
  PinIcon,
  PlusSignIcon,
  RefreshIcon,
  Search01Icon,
  ServerStack01Icon,
  Settings01Icon,
  SidebarLeft01Icon,
  SidebarRightIcon,
  SquareSplitHorizontalIcon,
  SquareSplitVerticalIcon,
  LayoutTwoColumnIcon,
  StopIcon,
  Sun03Icon,
  Tick02Icon,
  UserGroupIcon,
  SearchAddIcon,
  SearchMinusIcon,
  SearchFocusIcon,
  Tag01Icon,
  HourglassIcon,
  OctagonXIcon,
  Radar02Icon,
  CalendarRangeIcon,
  MessageAdd01Icon,
  ChartColumnIncreasingIcon,
  ArrowDown02Icon,
  ArrowRight02Icon,
  TrashIcon,
  EyeIcon,
  ArrowLeft02Icon,
  InboxUnreadIcon,
  ArrowUp02Icon,
  Tree01Icon,
  FeatherIcon,
  Layers01Icon,
  RewindIcon,
  CheckCheckIcon,
} from '@hugeicons/core-free-icons'
import { filled, glyph } from '../icons.tsx'

export const N = {
  home: glyph(Home01Icon),
  note: glyph(FeatherIcon),
  /** `ListChecksIcon` = CheckList. */
  tasks: glyph(CheckListIcon),
  schedules: glyph(CalendarRangeIcon),
  pullRequest: glyph(GitPullRequestIcon),
  /** `AnalyticsIcon`. */
  usage: glyph(ChartColumnIncreasingIcon),
  settings: glyph(Settings01Icon),
  search: glyph(Search01Icon),
  bell: glyph(Notification03Icon),
  laptop: glyph(LaptopIcon),
  server: glyph(ServerStack01Icon),
  globe: glyph(Globe02Icon),
  /** `NewThreadIcon` = PencilEdit02. */
  newThread: glyph(MessageAdd01Icon),
  /** `PencilIcon` = Edit03 (draft marker, Rename). */
  pencil: glyph(Edit03Icon),
  clock: glyph(Clock01Icon),
  folder: glyph(Folder01Icon, 2),
  folderOpen: glyph(FolderOpenIcon, 2),
  /** Add project: a folder with a plus. */
  folderAdd: glyph(FolderAddIcon, 2),
  /** Group projects (several repositories under one folder): stacked folders. */
  folders: glyph(FoldersIcon, 2),
  /** Group project mark: stacked layers, not another folder. */
  groupMark: glyph(Layers01Icon),
  /** Resume session: rewind, not another clock circle. */
  resume: glyph(RewindIcon),
  /** Mark all read: bare double tick, no circle. */
  markAllRead: glyph(CheckCheckIcon),
  /** One git repository of a group. */
  repo: glyph(RepositoryIcon),
  /** A missing member, an outside change. */
  alert: glyph(Alert02Icon),
  /** An instructions file (AGENTS.md, CLAUDE.md). */
  file: glyph(File02Icon),
  /** Preview. */
  eye: glyph(EyeIcon),
  /** Opens elsewhere (GitHub, Finder). */
  external: glyph(LinkSquare02Icon),
  chevronRight: glyph(ChevronRightIcon),
  chevronDown: glyph(ChevronDownIcon),
  arrowLeft: glyph(ArrowLeft02Icon),
  arrowRight: glyph(ArrowRight02Icon),
  arrowUp: glyph(ArrowUp02Icon),
  arrowDown: glyph(ArrowDown02Icon),
  /** `ArchiveIcon` = Archive02. */
  archive: glyph(Archive02Icon),
  /** Export a thread as a ZIP. */
  download: glyph(Download04Icon),
  /** `Trash2Icon` = Delete02 (Delete space). */
  trash: glyph(TrashIcon),
  /** The space editor's image well. */
  imageUpload: glyph(ImageUploadIcon),
  pin: glyph(PinIcon),
  pinFilled: filled(PinIcon),
  /** `WorktreeIcon` = GitFork. */
  worktree: glyph(Tree01Icon),
  branch: glyph(GitBranchIcon),
  /** `UsersIcon` = UserGroup (Create coordinator). */
  users: glyph(UserGroupIcon),
  filter: glyph(FilterIcon),
  tag: glyph(Tag01Icon),
  plus: glyph(PlusSignIcon),
  /** `HandoffIcon`. */
  handoff: glyph(ArrowDataTransferHorizontalIcon),
  /** `EllipsisIcon`. */
  ellipsis: glyph(MoreHorizontalIcon),
  /** `PanelRightCloseIcon` = SidebarRight. */
  panelRight: glyph(SidebarRightIcon),
  /** `WindowIcon` = AppWindowMac. */
  window: glyph(AppWindowMacIcon),
  /** `LayoutSidebarIcon` = SidebarLeft01. */
  layoutSidebar: glyph(SidebarLeft01Icon),
  /** Split right / Open to the right: hugeicons' `SquareSplitHorizontal` draws the vertical divider (a left | right split). */
  splitRight: glyph(SquareSplitHorizontalIcon),
  /** Split down / Open below: `SquareSplitVertical` draws the horizontal divider. */
  splitDown: glyph(SquareSplitVerticalIcon),
  /** `BackToParentIcon` = ArrowTurnBackward. */
  backToParent: glyph(ArrowTurnBackwardIcon),
  stop: filled(StopIcon),
  copy: glyph(Copy01Icon),
  check: glyph(Tick02Icon),
  x: glyph(Cancel01Icon),
  /** `Columns2Icon` = LayoutTwoColumn. */
  columns: glyph(LayoutTwoColumnIcon),
  command: glyph(CommandIcon),
  info: glyph(InformationCircleIcon),
  refresh: glyph(RefreshIcon),
  loader: glyph(Loading03Icon),
  circleCheck: glyph(CheckmarkCircle02Icon),
  sun: glyph(Sun03Icon),
  moon: glyph(Moon02Icon),
  /** Wake a snoozed thread: an alarm clock, not the notifications bell. */
  wake: glyph(AlarmClockIcon),
  /** Mark unread: mail, not the bell. */
  markUnread: glyph(Mail01Icon),
  /** Activity view: a pulse line, not the resume clock. */
  activity: glyph(Activity01Icon),
  /** Recap: history, not the clock. */
  recap: glyph(HistoryIcon),
  /** Find in thread: a searched file, not the palette magnifier. */
  find: glyph(FileSearchIcon),
  /** Agent settings: a bot, not the app gear. */
  agentSettings: glyph(BotIcon),
  /** Remove project: a folder leaving, not archive. */
  removeProject: glyph(FolderRemoveIcon, 2),
  /** Fork to another machine: a laptop arriving. */
  forkMachine: glyph(LaptopAddIcon),
  /** Continue on another machine: laptops in sync. */
  continueMachine: glyph(LaptopPhoneSyncIcon),
  /** Projects view: a folder library, not the add-group stack. */
  projectsView: glyph(FolderLibraryIcon, 2),
  /** A mention of you: a notification bubble, not the bell. */
  mention: glyph(NotificationBubbleIcon),
  /** Dismiss mentions: a double tick, not dismiss-all's single tick. */
  dismissMentions: glyph(TickDouble01Icon),
  /** Custom snooze: a calendar clock, not the resume clock. */
  snoozeCustom: glyph(CalendarClockIcon),
  /** Fork a thread: a branch sprouting, not the worktree fork. */
  forkThread: glyph(GitBranchPlusIcon),
  /** Thread status shapes: each state owns a silhouette, never a coloured dot. */
  statusPending: glyph(HourglassIcon),
  statusFailed: glyph(OctagonXIcon),
  statusMonitoring: glyph(Radar02Icon),
  statusUnread: glyph(InboxUnreadIcon),
  zoomIn: glyph(SearchAddIcon),
  zoomOut: glyph(SearchMinusIcon),
  actualSize: glyph(SearchFocusIcon),
} as const

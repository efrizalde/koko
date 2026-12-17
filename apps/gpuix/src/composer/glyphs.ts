// Composer glyphs, the same Hugeicons the desktop maps in `lib/kit/icons.tsx`
// (2.25 stroke unless noted). Pass to `<Icon source={…}>`.
import {
  AiSparklesIcon,
  Attachment01Icon,
  Bookmark01Icon,
  ClipboardCopyIcon,
  GitCompareIcon,
  Cancel01Icon,
  Clock01Icon,
  Comment01Icon,
  CommandLineIcon,
  CpuIcon,
  CubeIcon,
  Edit03Icon,
  FlashIcon,
  GitBranchIcon,
  GitForkIcon,
  GitPullRequestIcon,
  LockKeyholeIcon,
  LockOpenIcon,
  File01Icon,
  CursorPointer01Icon,
  FolderLibraryIcon,
  Image01Icon,
  Key01Icon,
  Target02Icon,
  Upload01Icon,
  WorkflowSquare01Icon,
  Note01Icon,
  PuzzleIcon,
  Refresh01Icon,
  RefreshIcon,
  Search01Icon,
  ShieldCheckIcon,
  StarIcon,
  SquareArrowDown01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { filled, glyph, ICONS } from '../icons.tsx'

export const G = {
  folder: ICONS.folder,
  /** `DeviceLaptopIcon` (Checkout). */
  laptop: ICONS.laptop,
  /** `LockKeyholeIcon` (Ask for approval): the closed padlock, same body as the open one. */
  lock: glyph(LockKeyholeIcon),
  /** `LockOpenIcon` (Full access): the open padlock. */
  lockOpen: glyph(LockOpenIcon),
  /** `PencilIcon` = Edit03 (Approve edits). */
  pencil: glyph(Edit03Icon),
  /** `ShieldCheckIcon` (Approve for me). */
  shieldCheck: glyph(ShieldCheckIcon),
  /** `CheckIcon` = Tick02. Menu radio indicators draw it at 12px with a 2 stroke. */
  check: glyph(Tick02Icon, 2),
  checkBold: glyph(Tick02Icon),
  paperclip: glyph(Attachment01Icon),
  branch: glyph(GitBranchIcon),
  /** `WorktreeIcon` = GitFork. */
  worktree: glyph(GitForkIcon),
  message: glyph(Comment01Icon),
  /** `NoteIcon`; rows in the @ picker draw every non-task glyph at stroke 2. */
  note: glyph(Note01Icon, 2),
  file: glyph(File01Icon),
  /** `WorkflowIcon` = WorkflowSquare01 (compact, reconnect, activity). */
  workflow: glyph(WorkflowSquare01Icon),
  /** `ChangesIcon`: a compare glyph, distinct from the edit pencil. */
  changes: glyph(GitCompareIcon),
  /** Stashed prompts: a bookmark, not the note glyph. */
  stash: glyph(Bookmark01Icon),
  /** Copy an attachment preview: a clipboard, not copy-message. */
  copyPreview: glyph(ClipboardCopyIcon),
  /** `FoldersIcon` = FolderLibrary at the folder stroke. */
  folders: glyph(FolderLibraryIcon, 2),
  star: glyph(StarIcon),
  starFilled: filled(StarIcon),
  refresh: glyph(RefreshIcon),
  /** `ResetIcon`: Refresh01 mirrored (the desktop flips it with `-scale-x-100`). */
  reset: glyph(Refresh01Icon)
    .replace(/(<svg[^>]*>)/, '$1<g transform="translate(24 0) scale(-1 1)">')
    .replace('</svg>', '</g></svg>'),
  x: glyph(Cancel01Icon),
  bolt: filled(FlashIcon),
  boltOutline: glyph(FlashIcon),
  skill: glyph(CubeIcon),
  plugin: glyph(PuzzleIcon),
  /** `GitPullRequestIcon`: a `#` pull-request reference and its picker rows. */
  pullRequest: glyph(GitPullRequestIcon),
  /** `CpuIcon`: a model reference for delegation. */
  model: glyph(CpuIcon),
  terminal: glyph(CommandLineIcon),
  search: glyph(Search01Icon),
  clock: glyph(Clock01Icon),
  /** `Key01Icon`: a stored secret's chip and the catcher's strip. */
  key: glyph(Key01Icon),
  /** `Target02Icon`: an element the user pointed at. */
  target: glyph(Target02Icon),
  pointer: glyph(CursorPointer01Icon),
  image: glyph(Image01Icon),
  upload: glyph(Upload01Icon),
  background: glyph(SquareArrowDown01Icon),
  spark: glyph(AiSparklesIcon, 1.75),
  stopOutline: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><rect x="2" y="2" width="12" height="12" rx="3" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  stop: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10" rx="2" fill="#000"/></svg>',
} as const

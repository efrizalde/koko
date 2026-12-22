// Composer glyphs by meaning (`icons/meanings.ts`). Pass to `<Icon source={…}>`.
import { glyph, identityGlyph, ICONS } from '../icons.tsx'

export const G = {
  folder: ICONS.folder,
  /** `DeviceLaptopIcon` (Checkout). */
  laptop: ICONS.laptop,
  /** `LockKeyholeIcon` (Ask for approval): the closed padlock, same body as the open one. */
  lock: glyph('lock-keyhole'),
  /** `LockOpenIcon` (Full access): the open padlock. */
  lockOpen: glyph('lock-open'),
  /** `PencilIcon` = Edit03 (Approve edits). */
  pencil: glyph('edit-03'),
  /** `ShieldCheckIcon` (Approve for me). */
  shieldCheck: glyph('shield-check'),
  /** `CheckIcon` = Tick02. Menu radio indicators draw it at 12px with a 2 stroke. */
  check: glyph('tick-02',2),
  checkBold: glyph('tick-02'),
  paperclip: glyph('attachment-01'),
  branch: glyph('git-branch'),
  /** `WorktreeIcon` = GitFork. */
  worktree: glyph('git-fork'),
  message: glyph('comment-01'),
  /** `NoteIcon`; rows in the @ picker draw every non-task glyph at stroke 2. */
  note: glyph('note-01',2),
  file: glyph('file-01'),
  /** `WorkflowIcon` = WorkflowSquare01 (compact, reconnect, activity). */
  workflow: glyph('compass'),
  /** `ChangesIcon`: a compare glyph, distinct from the edit pencil. */
  changes: glyph('git-compare'),
  /** Stashed prompts: a bookmark, not the note glyph. */
  stash: glyph('bookmark-01'),
  /** Copy an attachment preview: a clipboard, not copy-message. */
  copyPreview: glyph('copy-01'),
  /** `FoldersIcon` = FolderLibrary at the folder stroke. */
  folders: glyph('folder-library',2),
  star: glyph('star'),
  starFilled: glyph('star-filled'),
  refresh: glyph('rotate-clockwise'),
  /** `ResetIcon`: Refresh01 mirrored (the desktop flips it with `-scale-x-100`). */
  reset: glyph('refresh-01')
    .replace(/(<svg[^>]*>)/, '$1<g transform="translate(24 0) scale(-1 1)">')
    .replace('</svg>', '</g></svg>'),
  x: identityGlyph('cancel-01'),
  bolt: glyph('flash-filled'),
  boltOutline: glyph('flash'),
  skill: glyph('mortarboard-01'),
  plugin: glyph('puzzle'),
  /** `GitPullRequestIcon`: a `#` pull-request reference and its picker rows. */
  pullRequest: glyph('git-pull-request'),
  /** `CpuIcon`: a model reference for delegation. */
  model: glyph('ai-chip'),
  terminal: glyph('computer-terminal-01'),
  search: glyph('search-01'),
  clock: glyph('clock-01'),
  /** `Key01Icon`: a stored secret's chip and the catcher's strip. */
  key: glyph('key-01'),
  /** `Target02Icon`: an element the user pointed at. */
  target: glyph('crosshair'),
  pointer: glyph('cursor-pointer-01'),
  image: glyph('image-01'),
  upload: glyph('upload-01'),
  background: glyph('inbox'),
  spark: glyph('ai-sparkles',1.75),
  stopOutline: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><rect x="2" y="2" width="12" height="12" rx="3" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  stop: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10" rx="2" fill="#000"/></svg>',
} as const

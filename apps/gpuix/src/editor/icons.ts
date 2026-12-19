// Block icons for the slash menu and Turn into (desktop `views/notes/slashIcons.ts`).
import { glyph } from '../icons.tsx'
import type { SlashIcon } from './slash.ts'

export const SLASH_ICON: Record<SlashIcon, string> = {
  text: glyph('paragraph'),
  heading1: glyph('heading'),
  heading2: glyph('heading'),
  heading3: glyph('heading'),
  bullet: glyph('left-to-right-list-bullet'),
  number: glyph('left-to-right-list-number'),
  checklist: glyph('list-todo'),
  quote: glyph('message-square-quote'),
  code: glyph('source-code'),
  divider: glyph('minus-sign'),
  image: glyph('image-01'),
}

/** The "Make task" button's icon (desktop `taskLinks.ts`). */
export const TASK_ICON = glyph('task-01')

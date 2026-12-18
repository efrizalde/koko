// Block icons for the slash menu and Turn into (desktop `views/notes/slashIcons.ts`).
import {
  HeadingIcon,
  Image01Icon,
  LeftToRightListBulletIcon,
  LeftToRightListNumberIcon,
  ListTodoIcon,
  MinusSignIcon,
  ParagraphIcon,
  QuoteDownIcon,
  SourceCodeIcon,
  Task01Icon,
} from '@hugeicons/core-free-icons'
import { glyph } from '../icons.tsx'
import type { SlashIcon } from './slash.ts'

export const SLASH_ICON: Record<SlashIcon, string> = {
  text: glyph(ParagraphIcon),
  heading1: glyph(HeadingIcon),
  heading2: glyph(HeadingIcon),
  heading3: glyph(HeadingIcon),
  bullet: glyph(LeftToRightListBulletIcon),
  number: glyph(LeftToRightListNumberIcon),
  checklist: glyph(ListTodoIcon),
  quote: glyph(QuoteDownIcon),
  code: glyph(SourceCodeIcon),
  divider: glyph(MinusSignIcon),
  image: glyph(Image01Icon),
}

/** The "Make task" button's icon (desktop `taskLinks.ts`). */
export const TASK_ICON = glyph(Task01Icon)

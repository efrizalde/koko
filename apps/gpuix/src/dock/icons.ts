import {
  Activity01Icon,
  AppWindowMacIcon,
  CommandLineIcon,
  GitCommitIcon,
  GitCompareIcon,
  GridViewIcon,
  Link01Icon,
  MapsIcon,
  MapsRefreshIcon,
  NoteAddIcon,
  SlidersHorizontalIcon,
  TaskAdd01Icon,
  TrashIcon,
  FolderLibraryIcon,
} from '@hugeicons/core-free-icons'
import { glyph } from '../icons.tsx'

// The same marks as desktop lib/kit/icons.tsx.
export const DOCK_ICONS = {
  trash: glyph(TrashIcon),
  activity: glyph(Activity01Icon),
  changes: glyph(GitCompareIcon),
  terminal: glyph(CommandLineIcon),
  explorer: glyph(FolderLibraryIcon, 2),
  artifacts: glyph(GridViewIcon),
  preview: glyph(AppWindowMacIcon),
  commit: glyph(GitCommitIcon),
  map: glyph(MapsIcon),
  refresh: glyph(MapsRefreshIcon),
  links: glyph(Link01Icon),
  noteAdd: glyph(NoteAddIcon),
  taskAdd: glyph(TaskAdd01Icon),
  display: glyph(SlidersHorizontalIcon),
}

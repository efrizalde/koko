import { MenuItem } from '../nav/overlay.tsx'
import { DOCK_ICONS } from '../dock/icons.ts'
import { canShowThreadFile, showThreadFile } from './threadFiles.ts'
import { A } from '../motion/actionGlyphs.ts'

/** "Show in Koko Explorer" for a file a reply or an edit names. A component of its own so the check runs only while the menu is open; disabled for files the Explorer cannot list. */
export function ShowInExplorerItem({ threadId, file }: { threadId: string; file: string }) {
  return <MenuItem id="explorer" label="Show in Koko Explorer" icon={A.showExplorer} motion="showExplorer" disabled={!canShowThreadFile(threadId, file)} onSelect={() => showThreadFile(threadId, file)} />
}

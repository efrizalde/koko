// The large-paste notice: a tray above the composer when a paste attached as
// a text file instead of landing inline (`largePaste.ts`). It names the size,
// previews the first lines, and offers the inline undo; dismissing keeps the
// file. Nothing converts silently, and the file itself is removed like any
// other attachment.
import { formatBytes } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { Label, useTheme } from '../ui.tsx'
import { G } from './glyphs.ts'
import { pastePreview, type LargePaste } from './largePaste.ts'
import { TrayFrame } from './Tray.tsx'

export function PasteNotice({ paste, name, onInline, onKeep }: { paste: LargePaste; name: string; onInline: () => void; onKeep: () => void }) {
  const t = useTheme()
  return (
    <TrayFrame testId="paste-notice">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, minHeight: 32, paddingLeft: 4 }}>
        <Icon source={G.paperclip} size={14} color={t.textSecondary} />
        <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ flexShrink: 0 }}>{`Attached as ${name} · ${formatBytes(paste.bytes)}`}</Label>
        <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{pastePreview(paste.text)}</Label>
        <div style={{ flexGrow: 1 }} />
        <Button variant="ghost" size="sm" testId="paste-inline" onClick={onInline}>Paste inline instead</Button>
        <Button variant="primary" size="sm" testId="paste-keep" onClick={onKeep}>Keep as file</Button>
      </div>
    </TrayFrame>
  )
}

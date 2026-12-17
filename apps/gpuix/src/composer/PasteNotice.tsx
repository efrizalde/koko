import { useMemo } from 'react'
import { formatBytes } from '../../../../packages/koko-client/src/textPreview.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { Label, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { pasteInk } from './token-icons.ts'
import { G } from './glyphs.ts'
import { pastePreview, type LargePaste } from './largePaste.ts'

export function PasteNotice({ paste, name, token, onPreview, onInline, onKeep, onRemove }: {
  paste: LargePaste
  name: string
  token: string
  onPreview?: () => void
  onInline: () => void
  onKeep: () => void
  onRemove: () => void
}) {
  const t = useTheme()
  const sample = useMemo(() => pastePreview(paste.text, 1), [paste])
  return (
    <div testId="paste-notice" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, paddingBottom: 10, marginBottom: 10, borderBottomWidth: 1, borderColor: t.borderLight }}>
      <div testId={`attachment-${token.slice(1)}`} role="button" tabIndex={onPreview ? 0 : -1} aria-label={`Preview ${name}`}
        onClick={onPreview} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') onPreview?.() }}
        style={{ display: 'flex', alignItems: 'center', gap: 10, flexGrow: 1, flexShrink: 1, minWidth: 160, flexBasis: 160, cursor: onPreview ? 'pointer' : 'default' }}>
        <Icon source={G.file} size={18} color={pasteInk(t)} />
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flexShrink: 1, gap: 2 }}>
          <Label size={13} lineHeight={18} weight={500} color={t.text} truncate>{`Pasted text ${token.slice('@pasted'.length)} · ${formatBytes(paste.bytes)}`}</Label>
          <Label size={12} lineHeight={16} font={FONT_MONO} color={t.textSecondary} truncate>{sample}</Label>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <Button variant="ghost" size="sm" testId="paste-inline" onClick={onInline}>Paste inline</Button>
        <Button variant="ghost" size="sm" testId="paste-keep" onClick={onKeep}>Keep file</Button>
        <Button variant="ghost" size="sm" label="Remove pasted text" testId={`remove-attachment-${token.slice(1)}`} onClick={onRemove}><Icon source={G.x} size={14} color={t.textSecondary} /></Button>
      </div>
    </div>
  )
}

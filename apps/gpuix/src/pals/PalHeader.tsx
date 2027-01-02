// A Pal thread's header (#248 §1): the Pal's avatar, name and status in place of the thread title, and the button that opens
// its settings drawer. Right-click opens the same menu as the Pal's sidebar row.
import { useState } from 'react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { palStatusLine } from '../../../../packages/koko-client/src/pals.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { muted, Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { PalMarkGlyph, usePalMark } from './marks.tsx'
import { PalAvatar } from './PalAvatar.tsx'
import { PalMenu } from './PalsSection.tsx'
import { openPalSettings, useTaggedThreads, taggedWaitLabel } from './store.ts'

export function PalHeader({ pal, size = 'md' }: { pal: Pal; size?: 'md' | 'sm' }) {
  const t = useTheme()
  const mark = usePalMark(pal)
  const tagged = useTaggedThreads(pal.id)
  const status = mark === 'waiting' && tagged.size ? taggedWaitLabel(tagged) : palStatusLine(pal, mark)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const name = pal.profile.name || 'Untitled Pal'
  return (
    <div
      testId="pal-header"
      aria-label={status ? `${name}, ${status}` : name}
      onAuxClick={(e) => { if (e.isRightClick || e.button === 2) setMenuAt({ x: e.x ?? 0, y: e.y ?? 0 }) }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexShrink: 1 }}
    >
      <PalAvatar pal={pal} size={size === 'md' ? 22 : 18} />
      <Label color={t.text} weight={500} truncate style={{ flexShrink: 1 }}>{name}</Label>
      {status && size === 'md' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, flexShrink: 4 }}>
          <PalMarkGlyph mark={mark} />
          <Label color={muted(t, 0.75)} size={12} truncate>{status}</Label>
        </div>
      )}
      <Tip label="Pal settings" side="bottom">
        <IconButton icon={N.settings} label={`${name} settings`} size="sm" glyph={15} testId="pal-header-settings" onClick={() => openPalSettings(pal.id)} />
      </Tip>
      {menuAt && <PalMenu at={menuAt} pal={pal} onClose={() => setMenuAt(null)} />}
    </div>
  )
}

// Drop files anywhere on a thread or new chat pane (#2590): the pane is one drop target for its
// own composer, not just the composer card at its foot. The handler sits on the pane ancestor, so
// no covering layer ever blocks clicks; the surface shown while dragging is paint only
// (`pointerEvents: 'none'`) and clears on leave, drop, or drag end, which the native
// `onFileDragChange` reports as `hovered: false`. Surfaces inside the pane with their own file
// handling (the composer card, a pick card) stop propagation, so their drop stays theirs.
// Drag state lives here and `children` keeps its identity, so showing the surface does not
// re-render the transcript under it.
import { useState, type ReactNode } from 'react'
import { DROP_FADE } from '../motion/DropHighlight.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { alpha } from '../transcript/kit.tsx'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { dropFilesOnPane, paneDropShown } from './paneDrop.ts'

export function PaneDropSurface({ draftKey, enabled, pillAboveComposer = false, children }: {
  draftKey: string
  enabled: boolean
  /** The new chat composer sits near the pane centre, so its pill centres in the space above the card instead of straddling its top edge. Thread panes keep the pill centred. */
  pillAboveComposer?: boolean
  children: ReactNode
}) {
  const t = useTheme()
  const [hovered, setHovered] = useState(false)
  const shown = paneDropShown(enabled, hovered)
  return (
    <div
      testId="composer-pane-drop"
      onFileDragChange={(e) => setHovered(!!e.hovered)}
      onFileDrop={(e) => {
        setHovered(false)
        dropFilesOnPane(enabled, draftKey, e.paths)
      }}
      style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0 }}
    >
      {children}
      {(shown || PATCHED_NATIVE) && (
        <div
          testId="composer-pane-drop-surface"
          aria-hidden
          paintTransform={PATCHED_NATIVE && !REDUCED_MOTION ? { initial: { opacity: 0 }, animate: { opacity: shown ? 1 : 0 }, transition: DROP_FADE } : undefined}
          style={{
            position: 'absolute', left: 8, top: 8, right: 8, bottom: 8, borderRadius: 12,
            borderWidth: 1.5, borderColor: alpha(t.v('--color-border-focus'), 0.64),
            backgroundColor: alpha(t.v('--color-background-accent'), 0.1),
            display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
            pointerEvents: 'none', opacity: PATCHED_NATIVE && !REDUCED_MOTION ? undefined : shown ? 1 : 0,
          }}
        >
          {pillAboveComposer && <div style={{ flexGrow: 1, flexBasis: 0 }} />}
          <div style={{ display: 'flex', alignItems: 'center', paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, borderRadius: 8, borderWidth: 1, borderColor: alpha(t.v('--color-border-focus'), 0.42), backgroundColor: alpha(t.popover, 0.88), pointerEvents: 'none' }}>
            <Label color={t.text} size={12} weight={500}>Drop files to attach</Label>
          </div>
          {pillAboveComposer && <div style={{ flexGrow: 3, flexBasis: 0 }} />}
        </div>
      )}
    </div>
  )
}

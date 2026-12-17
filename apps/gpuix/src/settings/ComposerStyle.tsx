import { G } from '../composer/glyphs.ts'
import { COMPOSER_JOINT, COMPOSER_SHAPES, useComposerShape, type ComposerShape } from '../composer/surface.ts'
import { Icon } from '../icons.tsx'
import { useControls } from '../kit/controls.ts'
import { Label, useTheme } from '../ui.tsx'
import { PageBlock, SectionHeading } from './controls.tsx'

const names = { attached: 'Attached', flat: 'Flat', legacy: 'Legacy' }

// The thumbnails follow the active theme without mounting editors or opening a thread.
function Preview({ shape }: { shape: ComposerShape }) {
  const t = useTheme()
  const c = useControls()
  const attached = shape === 'attached'
  const legacy = shape === 'legacy'
  const fill = t.variant === 'dark' ? '#39393b' : '#ffffff'
  const plus = <Icon name="plus" size={13} color={t.textSecondary} />
  const send = <div style={{ display: 'flex', width: 17, height: 17, borderRadius: 9, justifyContent: 'center', alignItems: 'center', backgroundColor: c.send.bg }}>
    <Icon name="send" size={12} color={c.send.fg} />
  </div>
  const lock = <Icon source={G.lock} size={10} color={t.textSecondary} />
  return <div style={{ display: 'flex', flexDirection: 'column', width: '100%', pointerEvents: 'none',
    ...(legacy && { backgroundColor: fill, borderRadius: 11, padding: 3 }) }}>
    <div style={{ display: 'flex', alignItems: 'center', height: 29, gap: 6, paddingLeft: 7, paddingRight: 6,
      borderTopLeftRadius: 8, borderTopRightRadius: 8, borderBottomLeftRadius: 8, borderBottomRightRadius: attached ? 0 : 8,
      backgroundColor: fill }}>
      {!legacy && plus}
      <Label truncate size={10} lineHeight={14} color={t.textSecondary} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>{legacy ? 'Ask anything' : 'Type / for commands'}</Label>
      {!legacy && send}
    </div>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingLeft: 6, marginTop: legacy ? 9 : 0 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        {legacy && plus}
        {legacy && lock}
        <Icon source={G.note} size={10} color={t.textSecondary} />
      </div>
      <div style={{ position: 'relative', display: 'flex', gap: 5, alignItems: 'center', height: 24, paddingLeft: 7, paddingRight: 6,
        backgroundColor: attached ? fill : undefined, borderBottomLeftRadius: 8, borderBottomRightRadius: 8 }}>
        {attached && <svg source={COMPOSER_JOINT} style={{ position: 'absolute', top: 0, left: -8, width: 8, height: 8, color: fill }} />}
        <div style={{ width: 8, height: 8, borderWidth: 1.5, borderColor: t.iconSecondary, borderRadius: 4 }} />
        {!legacy && lock}
        <Label size={10} lineHeight={14} weight={500} color={t.text}>Opus</Label>
        {legacy && send}
      </div>
    </div>
  </div>
}

export function ComposerStyle({ onSelect }: { onSelect: (value: ComposerShape) => void }) {
  const t = useTheme()
  const c = useControls()
  const shape = useComposerShape()
  return <>
    <SectionHeading id="composer-style" title="Composer style" />
    <PageBlock>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, paddingBottom: 30 }}>
        {COMPOSER_SHAPES.map(value => {
          const selected = value === shape
          const choose = () => onSelect(value)
          return <div key={value} testId={`settings-composer-${value}`} role="button" tabIndex={0}
            aria-label={`${names[value]} composer${value === 'attached' ? ', default' : ''}`} aria-pressed={selected}
            onClick={choose} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') choose() }}
            style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 150, minWidth: 150, gap: 10,
              borderRadius: 10, cursor: 'pointer', hover: { opacity: selected ? 1 : 0.82 }, focusVisible: { outlineColor: c.focus, outlineWidth: 2, outlineOffset: 3 } }}>
            <div style={{ display: 'flex', alignItems: 'center', height: 124, padding: 12, borderRadius: 10,
              backgroundColor: t.variant === 'dark' ? '#19191a' : '#eeedef', borderWidth: 1, borderColor: selected ? c.accent : t.border,
              ...(selected && { boxShadow: { offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 2, color: c.acc(0.3) } }),
              pointerEvents: 'none' }}>
              <Preview shape={value} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, pointerEvents: 'none' }}>
              <Label size={13} weight={selected ? 600 : 500} color={selected ? c.accentFg : t.text}>{names[value]}</Label>
              {value === 'attached' && <Label size={12} color={t.textSecondary}>Default</Label>}
              <div style={{ flexGrow: 1 }} />
              {selected && <Icon source={G.check} size={16} color={c.accentFg} />}
            </div>
          </div>
        })}
      </div>
    </PageBlock>
  </>
}

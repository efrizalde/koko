import { G } from '../composer/glyphs.ts'
import { ComposerJoint, EditorTop, EditorBottom } from '../composer/ComposerJoint.tsx'
import { COMPOSER_SHAPES, setTranslucentComposer, useComposerShape, useTranslucentComposer, type ComposerShape } from '../composer/surface.ts'
import { Icon } from '../icons.tsx'
import { Switch } from '../kit/Switch.tsx'
import { useControls } from '../kit/controls.ts'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { Label, useTheme } from '../ui.tsx'
import { PageBlock, Row, SectionHeading } from './controls.tsx'

const names = { attached: 'Attached', flat: 'Flat', legacy: 'Legacy' }

// Keep the shapes and controls legible at thumbnail scale without mounting live editors.
function Preview({ shape }: { shape: ComposerShape }) {
  const t = useTheme()
  const c = useControls()
  const attached = shape === 'attached'
  const legacy = shape === 'legacy'
  const fill = t.variant === 'dark' ? '#414142' : '#ffffff'
  const plus = <Icon name="plus" size={13} color={t.textSecondary} />
  const send = <div style={{ display: 'flex', width: 18, height: 18, borderRadius: 9, justifyContent: 'center', alignItems: 'center', backgroundColor: c.send.bg }}>
    <Icon set="current" name="send" size={14} color={c.send.fg} />
  </div>
  const lock = <Icon source={G.lock} size={11} color={t.textSecondary} />
  return <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 236,
    ...(legacy && { backgroundColor: fill, borderRadius: 12, padding: 3 }) }}>
    <div style={{ position: 'relative', display: 'flex', alignItems: 'center', height: 30, gap: 7, paddingLeft: 7, paddingRight: 6,
      borderTopLeftRadius: 9, borderTopRightRadius: 9, borderBottomLeftRadius: 9, borderBottomRightRadius: attached ? 0 : 9,
      ...(!legacy && !attached && { borderWidth: 1, borderColor: t.border }),
      backgroundColor: fill }}>
      {attached && <EditorTop size={9} border={t.border} />}
      {!legacy && plus}
      <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', gap: 4 }}>
        <div style={{ width: '37%', height: 4, borderRadius: 2, backgroundColor: c.ink(0.32) }} />
        <div style={{ width: '16%', height: 4, borderRadius: 2, backgroundColor: c.ink(0.19) }} />
      </div>
      {!legacy && send}
    </div>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: attached ? 9 : 0, marginTop: legacy ? 8 : 0 }}>
      <div style={{ position: 'relative', display: 'flex', alignSelf: 'stretch', alignItems: 'center', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        {attached && <EditorBottom size={9} border={t.border} />}
        <div style={{ display: 'flex', paddingLeft: 6, gap: 5, alignItems: 'center' }}>
          {legacy && plus}
          <Icon source={G.note} size={11} color={t.textSecondary} />
          {legacy && lock}
        </div>
      </div>
      <div style={{ position: 'relative', display: 'flex', gap: 6, alignItems: 'center', height: 26, paddingLeft: 8, paddingRight: 6,
        backgroundColor: attached ? fill : undefined, borderBottomLeftRadius: 9, borderBottomRightRadius: 9 }}>
        {attached && <ComposerJoint size={9} fill={fill} border={t.border} />}
        <div style={{ width: 8, height: 8, borderWidth: 1.5, borderColor: t.iconSecondary, borderRadius: 4 }} />
        {!legacy && lock}
        <div style={{ width: 28, height: 4, borderRadius: 2, backgroundColor: c.ink(0.4) }} />
        {legacy && send}
      </div>
    </div>
  </div>
}

export function ComposerStyle({ onSelect }: { onSelect: (value: ComposerShape) => void }) {
  const t = useTheme()
  const c = useControls()
  const g = useGlass()
  const shape = useComposerShape()
  const translucent = useTranslucentComposer()
  const card = settingsCardStyle(t, g)
  return <>
    <SectionHeading id="composer-style" title="Composer style" />
    <PageBlock>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, paddingBottom: 12 }}>
        {COMPOSER_SHAPES.map(value => {
          const selected = value === shape
          const choose = () => onSelect(value)
          return <div key={value} testId={`settings-composer-${value}`} role="button" tabIndex={0}
            aria-label={`${names[value]} composer${value === 'attached' ? ', default' : ''}`} aria-pressed={selected}
            onClick={choose} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') choose() }}
            style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 162, minWidth: 162, padding: 14,
              borderRadius: 14, borderWidth: 1, borderColor: selected ? c.ink(0.55) : c.ink(0.08),
              backgroundColor: c.ink(selected ? 0.06 : 0.035), cursor: 'pointer',
              hover: { borderColor: c.ink(selected ? 0.6 : 0.25) },
              focusVisible: { outlineColor: c.focus, outlineWidth: 2, outlineOffset: 2 } }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 96, paddingBottom: 8, pointerEvents: 'none' }}>
              <Preview shape={value} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, pointerEvents: 'none' }}>
              <Label size={13} weight={selected ? 600 : 500} color={t.text}>{names[value]}</Label>
              {value === 'attached' && <Label size={12} color={t.textSecondary}>Default</Label>}
              <div style={{ flexGrow: 1 }} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, borderRadius: 8,
                ...(selected ? { backgroundColor: c.send.bg } : { borderWidth: 1, borderColor: c.ink(0.26) }) }}>
                {selected && <Icon set="current" source={G.check} size={12} color={c.send.fg} />}
              </div>
            </div>
          </div>
        })}
      </div>
      <div style={{ ...card, borderRadius: 12, marginBottom: 30 }}>
        <Row searchId="translucent-composer" title="Translucent composer" description="Blur messages as they scroll behind the input and controls. Follows your system accessibility settings.">
          <Switch aria-label="Translucent composer" testId="settings-composer-translucent" checked={translucent} onCheckedChange={setTranslucentComposer} />
        </Row>
      </div>
    </PageBlock>
  </>
}

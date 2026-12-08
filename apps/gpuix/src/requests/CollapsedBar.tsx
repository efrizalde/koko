// The slim bar a pending request folds into while the reader reads the
// transcript (`collapse.ts`), and the quiet "Hide" control that folds it.
// The bar sits in the same stacked panel the card would, so expanding puts
// the card back in place; the whole bar is one keyboard-reachable button.
import { Icon } from '../icons.tsx'
import { Label } from '../ui.tsx'
import { useCardTokens } from './Card.tsx'
import { collapsedBarLabel } from './collapse.ts'
import { RG } from './glyphs.ts'

export function CollapsedRequestBar({ title, count, onExpand }: { title: string; count: number; onExpand: () => void }) {
  const k = useCardTokens()
  return (
    <div testId="request-collapsed-bar" role="button" aria-label={`${title}. Show the request`} tabIndex={0} autoFocus onClick={onExpand} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onExpand() }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, height: 32, marginLeft: 6, marginRight: 6, marginTop: 4, marginBottom: 2, paddingLeft: 10, paddingRight: 8, borderRadius: 10, cursor: 'pointer', minWidth: 0, hover: { backgroundColor: k.hover } }}>
      <Icon source={RG.clock} size={14} color={k.t.textTertiary} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: 'hidden' }}>
        <Label color={k.t.textSecondary} size={12.5} lineHeight={18} weight={500} truncate>{collapsedBarLabel(title, count)}</Label>
      </div>
      <Label color={k.t.textTertiary} size={12.5} lineHeight={18} weight={500}>Show</Label>
    </div>
  )
}

/** Folds the card below it to its bar; quiet, so the card stays the focus. */
export function HideRequestControl({ onHide }: { onHide: () => void }) {
  const k = useCardTokens()
  return (
    <div style={{ display: 'flex', justifyContent: 'flex-end', marginLeft: 6, marginRight: 6, marginTop: 4, marginBottom: -2 }}>
      <div testId="request-hide" role="button" aria-label="Hide this request while reading" tabIndex={0} onClick={onHide} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onHide() }}
        style={{ display: 'flex', alignItems: 'center', height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 7, cursor: 'pointer', hover: { backgroundColor: k.hover } }}>
        <Label color={k.t.textTertiary} size={12} lineHeight={16} weight={500}>Hide while I read</Label>
      </div>
    </div>
  )
}

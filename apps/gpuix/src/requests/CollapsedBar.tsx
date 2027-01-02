// The slim bar a pending request folds into while the reader reads the
// transcript (`collapse.ts`).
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
      style={{ display: 'flex', alignItems: 'center', gap: 8, height: 32, margin: 4, paddingLeft: 10, paddingRight: 10, borderRadius: 8, cursor: 'pointer', minWidth: 0, hover: { backgroundColor: k.hover }, focusVisible: { outlineWidth: 2, outlineOffset: 0, outlineColor: k.c.focus } }}>
      <Icon source={RG.clock} size={14} color={k.t.textTertiary} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: 'hidden' }}>
        <Label color={k.t.text} size={13} lineHeight={18} weight={500} truncate>{collapsedBarLabel(title, count)}</Label>
      </div>
      <Label color={k.highlightFg} size={12} lineHeight={18} weight={500}>Show</Label>
    </div>
  )
}

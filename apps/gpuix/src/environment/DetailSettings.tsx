import { useCallback, useState } from 'react'
import { IconButton } from '../kit/IconButton.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { load, save } from '../shell/persist.ts'
import { Label, useTheme } from '../ui.tsx'
import { defaults, defaultOrder, sectionHidden, sectionOrder, sections, type Section, type Hidden } from './detailLayout.ts'
import { A } from '../motion/actionGlyphs.ts'

interface Layout {
  order: Section[]
  hidden: Hidden
  empty: Hidden
  reportEmpty(id: Section, value: boolean): void
  sorting: boolean
  setSorting(value: boolean): void
  toggle(id: Section): void
  move(from: number, to: number): void
  reset(): void
}

export function useDetailLayout(scope: string): Layout {
  const hiddenKey = `koko.env.hidden.${scope}`
  const orderKey = `koko.env.order.${scope}`
  const [order, setOrder] = useState(() => sectionOrder(load(orderKey, null)))
  const [hidden, setHidden] = useState<Hidden>(() => ({ ...defaults, ...sectionHidden(load(hiddenKey, load('koko.env.hidden', {}))) }))
  const [sorting, setSorting] = useState(false)
  const [empty, setEmpty] = useState<Hidden>({})
  const reportEmpty = useCallback((id: Section, value: boolean) => {
    setEmpty(previous => ({ ...previous, [id]: value }))
  }, [])
  const toggle = (id: Section) => {
    const next = { ...hidden, [id]: !hidden[id] && !empty[id] }
    setHidden(next)
    save(hiddenKey, next)
  }
  const move = (from: number, to: number) => {
    const next = [...order]
    next.splice(to, 0, ...next.splice(from, 1))
    setOrder(next)
    save(orderKey, next)
  }
  const reset = () => {
    setHidden(defaults)
    setOrder(defaultOrder)
    save(hiddenKey, defaults)
    save(orderKey, undefined)
  }
  return { order, hidden, empty, reportEmpty, sorting, setSorting, toggle, move, reset }
}

export function DetailSettings({ layout, height }: { layout: Layout; height: number }) {
  if (layout.sorting) return <Tip side="bottom" size={24} label="Finish reordering"><IconButton testId="environment-sort-done" label="Finish reordering" size="sm" icon={A.finishReordering} onClick={() => layout.setSorting(false)} /></Tip>
  return <Menu testId="environment-sections" align="end" width={230} panel={{ maxHeight: Math.min(580, height), overflow: 'scroll' }}
    trigger={open => <Tip side="bottom" size={24} label="Customize thread details" disabled={open}><IconButton label="Customize thread details" size="sm" icon={A.customizeThreadDetails} /></Tip>}>
    <MenuItem id="order" label="Reorder sections" testId="environment-sort" icon={A.reorderSections} onSelect={() => layout.setSorting(true)} />
    <MenuItem id="reset" label="Restore defaults" icon={A.restoreDefaults} onSelect={layout.reset} />
    <MenuSeparator />
    <MenuLabel>Show in this thread</MenuLabel>
    {layout.order.map(id => <MenuItem key={id} id={id} testId={`environment-section-${id}`} label={sections[id]} checked={!layout.hidden[id] && !layout.empty[id]} keepOpen onSelect={() => layout.toggle(id)} />)}
  </Menu>
}

export function ReorderSections({ layout }: { layout: Layout }) {
  const t = useTheme()
  return <>{layout.order.map((id, i) => <div key={id} style={{ display: 'flex', flexShrink: 0, height: 28, paddingLeft: 6, alignItems: 'center' }}>
    <Label color={layout.hidden[id] ? t.textSecondary : t.text} size={13} truncate style={{ flexGrow: 1 }}>{sections[id]}</Label>
    {[-1, 1].map(step => {
      const label = `Move ${sections[id]} ${step < 0 ? 'up' : 'down'}`
      return <Tip key={step} label={label} size={24} side="left"><IconButton label={label} size="sm" icon={step < 0 ? N.arrowUp : N.arrowDown}
        testId={`environment-${id}-${step < 0 ? 'up' : 'down'}`} disabled={!layout.order[i + step]} onClick={() => layout.move(i, i + step)} /></Tip>
    })}
  </div>)}</>
}

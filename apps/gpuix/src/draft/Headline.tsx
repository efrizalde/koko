// The new chat's headline (ADE-62 round 2, variant "Title"): a small line saying what is about to happen ("Let's work in"),
// and the project as the hero, which is the project picker. Long names step down 34 → 28 → 24 pt by length, then truncate with
// the full name in a tooltip. Free chat reads "Free chat"; its menu switches to a project. The menu lists projects most
// recently used first (`projectPicker.ts`) under a search field, with Free chat and Add project kept at the bottom.
import { memo, useMemo, useState } from 'react'
import { COORDINATOR_DRAFT_HINT } from '../../../../packages/koko-client/src/coordinator.ts'
import { Icon } from '../icons.tsx'
import { G } from '../composer/glyphs.ts'
import { muted, PickerItem, PickerMenu, PickerSeparator } from '../composer/Menu.tsx'
import { RADIUS } from '../kit/controls.ts'
import { SearchField } from '../kit/SearchField.tsx'
import { Swap } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { COLUMN } from '../Transcript.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { heroChevron, heroType } from './model.ts'
import { filterPickerProjects, labelMatchesSearch, projectPickerSpoken, type PickerProject } from './projectPicker.ts'

/** The hero's height: 46 at every type size, so a project change never moves the composer. */
export const HERO_HEIGHT = 46

export const Headline = memo(function Headline({ projects, projectId, name, coordinator, onPick, onAddProject, frozen = false }: {
  /** Picker rows in recent-first order (`orderPickerProjects`). */
  projects: PickerProject[]
  projectId: string | null
  /** The project's name, or null for a free chat. */
  name: string | null
  coordinator: boolean
  onPick: (id: string | null) => void
  /** Add a project folder; absent hides the row. A Coordinator never offers it. */
  onAddProject?: () => void
  /** A frozen copy (the send transition's exit layer): no menu. */
  frozen?: boolean
}) {
  const t = useTheme()
  const label = name ?? 'Free chat'
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState<string | null>(null)
  const rows = useMemo(() => filterPickerProjects(projects, query), [projects, query])
  const showFree = !coordinator && labelMatchesSearch('Free chat', query)
  const showAdd = !coordinator && !!onAddProject && labelMatchesSearch('Add project', query)
  const spoken = projectPickerSpoken({ query, results: rows.length, selected: label })
  const close = () => { setOpen(false); setQuery('') }
  const pick = (id: string | null) => { close(); onPick(id) }
  const add = () => { close(); onAddProject?.() }
  // Enter in the search field picks the highlighted row, else the first
  // match, so typing a name and pressing Enter is the whole gesture. While
  // a query is present the first match is highlighted, so the row Enter
  // will pick is never invisible.
  const visible = [...rows.map((row) => row.project.id), ...(showFree ? ['free'] : []), ...(showAdd ? ['add'] : [])]
  const submit = () => {
    const chosen = active && visible.includes(active) ? active : visible[0]
    if (chosen === 'free') pick(null)
    else if (chosen === 'add') add()
    else if (chosen) pick(chosen)
  }
  const hero = (isOpen: boolean) => <HeroTrigger name={label} open={isOpen} />
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%' }}>
      {coordinator && <Label color={t.textTertiary} size={13} lineHeight={18} weight={500}>Coordinator</Label>}
      <div style={{ display: 'flex', justifyContent: 'center', width: '100%', marginTop: 4, height: HERO_HEIGHT }}>
        {frozen ? hero(false) : (
          <PickerMenu
            testId="heading-project"
            label="Project"
            side="bottom"
            align="center"
            // GPUIX puts a centred layer's far edge on the trigger's centre (`Tip`): half the width brings it back.
            alignOffset={170}
            sideOffset={6}
            width={340}
            open={open}
            onOpenChange={(next) => { setOpen(next); if (!next) setQuery('') }}
            onActiveChange={setActive}
            highlightId={query ? visible[0] ?? null : null}
            rootStyle={{ maxWidth: COLUMN - 48 }}
            trigger={(isOpen) => [...label].length > 40
              ? <Tip label={label} side="bottom" size={Math.min(COLUMN - 48, [...label].length * 13)}><div style={{ display: 'flex', minWidth: 0 }}>{hero(isOpen)}</div></Tip>
              : hero(isOpen)}
          >
            <div testId="heading-project-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
            <div style={{ display: 'flex', paddingLeft: 4, paddingRight: 4, paddingBottom: 4 }}>
              <SearchField
                testId="heading-project-search"
                label="Search projects"
                placeholder="Search projects"
                autoFocus
                shell={{ boxShadow: undefined }}
                width="100%"
                value={query}
                onChange={setQuery}
                // Escape closes the picker only, never the surface behind it.
                onKeyDown={(e) => { if (e.key === 'escape') { e.preventDefault(); close() } }}
                onSubmit={submit}
              />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', maxHeight: 280, overflowY: 'scroll' }}>
              {rows.map(({ project: p, hint }, index) => (
                <PickerItem key={p.id} id={p.id} order={index} testId={`heading-project-${p.id}`} onSelect={() => pick(p.id)}>
                  <Icon name="folder" size={18} color={t.text} style={{ opacity: 0.8 }} />
                  <Label color={t.text} truncate style={{ flexGrow: 1 }}>{p.name}</Label>
                  {hint && <Label color={muted(t, 0.7)} size={12} truncate style={{ flexShrink: 1, maxWidth: 130 }}>{hint}</Label>}
                  {p.id === projectId && <Icon source={G.checkBold} size={14} color={t.text} />}
                </PickerItem>
              ))}
              {rows.length === 0 && !showFree && !showAdd && (
                <PickerItem id="__empty" disabled onSelect={() => {}}>
                  <Label color={t.textSecondary} truncate>{projects.length ? 'No project matches.' : 'No projects yet.'}</Label>
                </PickerItem>
              )}
            </div>
            {/* A Coordinator always has a project. Free chat and Add project stay at the bottom, search or not. */}
            {(showFree || showAdd) && <PickerSeparator />}
            {showFree && (
              <PickerItem id="free" order={rows.length} testId="heading-project-free" onSelect={() => pick(null)}>
                <Icon source={G.message} size={18} color={t.text} style={{ opacity: 0.8 }} />
                <Label color={t.text} truncate style={{ flexGrow: 1 }}>Free chat</Label>
                {!projectId && <Icon source={G.checkBold} size={14} color={t.text} />}
              </PickerItem>
            )}
            {showAdd && (
              <PickerItem id="add" order={rows.length + (showFree ? 1 : 0)} testId="heading-project-add" onSelect={add}>
                <Icon source={N.folderAdd} size={18} color={t.text} style={{ opacity: 0.8 }} />
                <Label color={t.text} truncate style={{ flexGrow: 1 }}>Add project</Label>
              </PickerItem>
            )}
          </PickerMenu>
        )}
      </div>
      {coordinator && (
        <div style={{ display: 'flex', marginTop: 10 }}>
          <Label color={ink(t, 0.6)} size={13} lineHeight={18}>{COORDINATOR_DRAFT_HINT}</Label>
        </div>
      )}
    </div>
  )
})

/** A chevron-down drawn for the hero, cropped to its ink (16 × 9), so the gap and centring are the glyph's own; its stroke
 *  follows the 600-weight stems instead of the 1.5 of the 24 px icon set. `stroke` is in points at `width`. */
const chevronSvg = (width: number, stroke: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9" fill="none"><path d="M1.75 1.75 8 7.25 14.25 1.75" stroke="currentColor" stroke-width="${(stroke * 16) / width}" stroke-linecap="round" stroke-linejoin="round"/></svg>`

/**
 * The hero picker's trigger (spec: 46 tall, 0 10 0 14, `RADIUS.lg`): hug-width, so a project change swaps the label with the
 * kit's `Swap` and never tweens a width. Hover and open fill with the ink wash; no press scale (it is a wide control).
 */
function HeroTrigger({ name, open }: { name: string; open: boolean }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const { size, lineHeight } = heroType(name)
  const chevron = heroChevron(size)
  const fill = ink(t, t.variant === 'dark' ? 0.07 : 0.055)
  return (
    <div
      testId="draft-hero"
      aria-label={`Project: ${name}. Change project`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: chevron.gap,
        height: HERO_HEIGHT,
        minWidth: 0,
        maxWidth: COLUMN - 48,
        paddingLeft: 14,
        paddingRight: 10,
        borderRadius: RADIUS.lg,
        cursor: 'pointer',
        backgroundColor: open ? fill : 'rgba(0, 0, 0, 0)',
        hover: { backgroundColor: fill },
      }}
    >
      <Swap active={name} still innerStyle={{ minWidth: 0 }} style={{ minWidth: 0, flexShrink: 1, justifyContent: 'flex-start' }}>
        <Label color={t.text} size={Math.min(size, 24)} lineHeight={lineHeight} weight={500} truncate>{name}</Label>
      </Swap>
      {/* Centred on the lowercase body (baseline to x-height), not the line box: `nudge` points down from the box's centre. */}
      <svg
        testId="draft-hero-chevron"
        source={chevronSvg(chevron.width, chevron.stroke)}
        style={{ width: chevron.width, height: (chevron.width * 9) / 16, flexShrink: 0, marginTop: chevron.nudge * 2, color: hover || open ? t.textSecondary : t.textTertiary, pointerEvents: 'none' }}
      />
    </div>
  )
}

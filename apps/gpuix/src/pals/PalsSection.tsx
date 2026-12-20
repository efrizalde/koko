// Portions adapted from Cindy (https://github.com/makecindy/cindy), Copyright 2026 XD Inc., Apache License 2.0. Modified for Koko.
//
// The sidebar's Pals section (#248 §1): pinned Pals as tiles, then the rest by last activity, each with one mark (waiting for
// you beats unread). Every Pal has the same menu from a right-click, the context-menu key (it opens below the control) and a
// visible overflow button. "New Pal" opens the create dialog; hidden Pals show from the section's options. On a daemon
// without Pals the section is absent. While another computer publishes Pals a computer filter beside the title lists one
// computer's Pals at a time, and New Pal creates on the selected computer.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { palSections, palThreads, PAL_MARK_LABEL } from '../../../../packages/koko-client/src/pals.ts'
import { glyph } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { highlightRing } from '../kit/highlightRing.ts'
import { ContextMenu, Menu, MenuItem, MenuLabel, MenuSeparator, muted, Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { pressRow } from '../shell/motion.ts'
import { accent, accentActive, INSET } from '../sidebar/rows.tsx'
import { iconGap, rowIndent } from '../sidebar/marks.tsx'
import { useApp } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { usePalMark } from './marks.tsx'
import { PalGroupsArea } from './GroupsSection.tsx'
import { PalAvatar, palStateColor } from './PalAvatar.tsx'
import { askDeletePal, duplicatePal, openCreatePal, openPal, openPalOnboarding, openPalSettings, setPalFlags, setRemotePalThreadIds, usePals } from './store.ts'
import { ComputerFilter, PalsEmptyLine, PalTransferItems, RemotePalsList, useImportPal } from './transfer/ComputerPals.tsx'
import { computerChoices, newPalLabel, selectedChoice, showComputerFilter } from './transfer/logic.ts'
import { remotePalThreadIds, useComputerPals, useLocalComputerName, useRemotePals, useRemotePalsFeed } from './transfer/remote.ts'

const HIDE = glyph('eye-off')
const SHOW = glyph('eye')
/** Cards shown before "Show more" (2 rows of 4). */
const CARD_LIMIT = 8

type MenuAt = { x: number; y: number }

/** Right-click, Shift+F10 or the context-menu key, and the overflow button all open the same menu. */
function useRowMenu() {
  const [at, setAt] = useState<MenuAt | null>(null)
  const { renderer } = useGpuix()
  const ref = useRef<PublicInstance | null>(null)
  const below = () => {
    const bounds = ref.current ? renderer?.getElementBounds?.(ref.current.id) : null
    setAt({ x: bounds?.x ?? 0, y: (bounds?.y ?? 0) + (bounds?.height ?? 0) })
  }
  return {
    at,
    ref,
    close: () => setAt(null),
    below,
    onAuxClick: (e: { isRightClick?: boolean; button?: number; x?: number; y?: number }) => {
      if (e.isRightClick || e.button === 2) setAt({ x: e.x ?? 0, y: e.y ?? 0 })
    },
    onMenuKey: (e: { key?: string; modifiers?: { shift?: boolean } }) => {
      if ((e.key === 'f10' && e.modifiers?.shift) || e.key === 'contextmenu') { below(); return true }
      return false
    },
  }
}

/** Whether one of the Pal's threads is the open one. */
function usePalSelected(pal: Pal): boolean {
  const selectedId = useApp((s) => s.selectedId)
  const page = useNav((s) => s.page)
  return page === 'home' && !!selectedId && palThreads(pal).includes(selectedId)
}

export function PalsSection() {
  const t = useTheme()
  const supported = usePals((s) => s.supported)
  const pals = usePals((s) => s.pals)
  const sections = useMemo(() => palSections(pals), [pals])
  const [showHidden, setShowHidden] = useState(false)
  const [expanded, setExpanded] = useState(false)
  // Other computers' Pals: one computer at a time, behind a filter shown only while another computer publishes Pals.
  useRemotePalsFeed()
  const remotes = useComputerPals()
  const localName = useLocalComputerName()
  const selected = useRemotePals((s) => s.selected)
  const byMachine = useRemotePals((s) => s.byMachine)
  useEffect(() => { setRemotePalThreadIds(remotePalThreadIds()) }, [byMachine])
  const choices = computerChoices({ name: localName, pals }, remotes, selected)
  const choice = selectedChoice(choices, selected)
  const importPal = useImportPal(choice.machineId)
  if (supported !== true) return null
  const remote = choice.machineId ? remotes.find((other) => other.machineId === choice.machineId) : undefined
  const newLabel = newPalLabel(choice)
  const allCards = showHidden ? [...sections.tiles, ...sections.rows, ...sections.hidden] : [...sections.tiles, ...sections.rows]
  const shownCards = expanded ? allCards : allCards.slice(0, CARD_LIMIT)
  const more = allCards.length - shownCards.length
  return (
    <div testId="pals-section" style={{ display: 'flex', flexDirection: 'column', paddingTop: 6, paddingBottom: 2 }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 28, paddingLeft: rowIndent(0) + INSET.paddingLeft, paddingRight: 6 + INSET.paddingRight, gap: iconGap }}>
        <Label color={muted(t, 0.58)}>Pals</Label>
        {showComputerFilter(choices) ? <ComputerFilter choices={choices} choice={choice} /> : null}
        <div style={{ flexGrow: 1 }} />
        <Tip label={newLabel} side="bottom">
          <IconButton icon={N.plus} label={newLabel} size="sm" glyph={15} testId="pals-new" onClick={openCreatePal} />
        </Tip>
        <Menu
          align="end"
          minWidth={200}
          testId="pals-options"
          trigger={() => <IconButton icon={N.ellipsis} motion="fileActions" label="Pals options" size="sm" glyph={15} tabIndex={-1} testId="pals-options-button" />}
        >
          <MenuItem id="new" icon={N.plus} label={newLabel} onSelect={openCreatePal} />
          <MenuItem id="onboarding" testId="pals-open-onboarding" icon={N.settings} label="Set up Pals…" onSelect={openPalOnboarding} />
          <MenuItem id="import" testId="pals-import" icon={N.folderOpen} label="Import Pal…" onSelect={importPal} />
          <MenuItem
            id="hidden"
            testId="pals-show-hidden"
            icon={showHidden ? HIDE : SHOW}
            label={showHidden ? 'Hide hidden Pals' : sections.hidden.length ? `Show hidden Pals (${sections.hidden.length})` : 'Show hidden Pals'}
            disabled={!showHidden && sections.hidden.length === 0}
            onSelect={() => setShowHidden(!showHidden)}
          />
          {sections.hidden.length > 0 && <MenuSeparator />}
          {sections.hidden.length > 0 && <MenuLabel>Hidden</MenuLabel>}
          {sections.hidden.map((pal) => (
            <MenuItem key={pal.id} id={`hidden-${pal.id}`} label={pal.profile.name} detail="Show" onSelect={() => void setPalFlags(pal, { hidden: false })} />
          ))}
        </Menu>
      </div>
      {remote && <RemotePalsList machineId={remote.machineId} name={remote.name} pals={remote.pals ?? []} />}
      {!remote && shownCards.length > 0 && (
        <div testId="pals-grid" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, paddingLeft: INSET.paddingLeft + 4, paddingRight: INSET.paddingRight + 4, paddingTop: 2, paddingBottom: 4 }}>
          {shownCards.map((pal) => <PalCard key={pal.id} pal={pal} />)}
        </div>
      )}
      {!remote && (more > 0 || expanded) ? (
        <div style={{ paddingTop: 2, ...INSET }}>
          <div
            testId="pals-more"
            role="button"
            tabIndex={0}
            aria-label={expanded ? 'Show fewer Pals' : `Show ${more} more Pals`}
            onClick={() => setExpanded(!expanded)}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setExpanded(!expanded) }}
            style={{ display: 'flex', alignItems: 'center', height: 24, paddingLeft: rowIndent(0) + 20, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: accent(t) } }}
          >
            <Label color={muted(t, 0.58)} size={12}>{expanded ? 'Show fewer' : `Show ${more} more`}</Label>
          </div>
        </div>
      ) : null}
      {!remote && pals.length === 0 && !showComputerFilter(choices) && (
        <div style={{ display: 'flex', alignItems: 'center', height: 28, paddingLeft: rowIndent(0) + INSET.paddingLeft + 20 }}>
          <Label color={muted(t, 0.48)}>No Pals yet</Label>
        </div>
      )}
      {!remote && showComputerFilter(choices) && <PalsEmptyLine pals={pals} computer={localName} />}
      {!remote && pals.length > 0 && <PalGroupsArea />}
    </div>
  )
}

/** A compact Pal card for the 4-column sidebar grid: state ring avatar, status dot, and name. */
function PalCard({ pal }: { pal: Pal }) {
  const t = useTheme()
  const menu = useRowMenu()
  const mark = usePalMark(pal)
  const selected = usePalSelected(pal)
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const name = pal.profile.name || 'Untitled Pal'
  const ring = mark === 'none' ? 'idle' : mark
  const fill = selected ? accentActive(t) : hover || focused ? accent(t) : ink(t, 0.025)
  const borderColor = selected ? t.link : hover || focused ? ink(t, 0.14) : ink(t, 0.06)
  return (
    <div style={{ position: 'relative', width: 56, flexShrink: 0 }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <div
        testId={`pal-card-${pal.id}`}
        ref={(el) => { menu.ref.current = el }}
        role="button"
        tabIndex={0}
        aria-label={[name, PAL_MARK_LABEL[mark], pal.pinned ? 'pinned' : '', pal.hidden ? 'hidden' : ''].filter(Boolean).join(', ')}
        aria-current={selected ? 'page' : undefined}
        onClick={() => void openPal(pal)}
        onAuxClick={menu.onAuxClick}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(e) => {
          if (menu.onMenuKey(e)) return
          if (e.key === 'enter' || e.key === 'space') void openPal(pal)
        }}
        style={{
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
          gap: 5, width: 56, height: 66, paddingLeft: 3, paddingRight: 3, paddingTop: 6, paddingBottom: 5,
          borderRadius: 10, borderWidth: 1, borderColor, cursor: 'pointer', backgroundColor: fill,
          ...(focused ? { boxShadow: highlightRing(t) } : {}),
          ...(pal.hidden ? { opacity: 0.6 } : {}),
          ...pressRow(t, fill ?? accent(t)),
        }}
      >
        <PalAvatar pal={pal} size={24} ring={ring} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3, maxWidth: '100%' }}>
          <div style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: palStateColor(t, ring), flexShrink: 0 }} />
          <Label color={selected ? t.text : ink(t, 0.85)} size={10} lineHeight={13} truncate style={{ maxWidth: 42 }}>{name}</Label>
        </div>
      </div>
      {(hover || focused || !!menu.at) && (
        <div style={{ position: 'absolute', top: 1, right: 1, display: 'flex' }}>
          <IconButton icon={N.ellipsis} label={`${name} actions`} size="sm" glyph={12} testId={`pal-card-more-${pal.id}`} onClick={menu.below} />
        </div>
      )}
      {menu.at && <PalMenu at={menu.at} pal={pal} onClose={menu.close} />}
    </div>
  )
}

/** The menu every Pal row, tile and header shares. */
export function PalMenu({ at, pal, onClose, priority }: { at: MenuAt; pal: Pal; onClose: () => void; priority?: number }) {
  return (
    <ContextMenu at={at} onClose={onClose} width={200} testId="pal-menu" priority={priority}>
      <PalMenuItems pal={pal} />
    </ContextMenu>
  )
}

export function PalMenuItems({ pal, open = true }: { pal: Pal; open?: boolean }) {
  return (
    <>
      {open && <MenuItem id="open" testId="pal-menu-open" icon={N.arrowRight} label="Open" onSelect={() => void openPal(pal)} />}
      <MenuItem id="pin" testId="pal-menu-pin" icon={pal.pinned ? N.pinFilled : N.pin} motion="pin" label={pal.pinned ? 'Unpin' : 'Pin'} onSelect={() => void setPalFlags(pal, { pinned: !pal.pinned })} />
      <MenuItem id="hide" testId="pal-menu-hide" icon={pal.hidden ? SHOW : HIDE} label={pal.hidden ? 'Show' : 'Hide'} onSelect={() => void setPalFlags(pal, { hidden: !pal.hidden })} />
      {!pal.built_in && <MenuItem id="duplicate" testId="pal-menu-duplicate" icon={N.copy} label="Duplicate" onSelect={() => void duplicatePal(pal)} />}
      <MenuItem id="settings" testId="pal-menu-settings" icon={N.settings} label="Settings" onSelect={() => openPalSettings(pal.id)} />
      <PalTransferItems pal={pal} />
      <MenuSeparator />
      <MenuItem id="delete" testId="pal-menu-delete" icon={N.trash} label="Delete…" destructive onSelect={() => askDeletePal(pal.id)} />
    </>
  )
}

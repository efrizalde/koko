// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// The sidebar's Pals section (#248 §1): responsive 4-column card grid (pinned first, then by last activity), each card
// pairing the Pal's state-ringed avatar with its name. Every Pal shares the same menu from right-click, Shift+F10, or
// the quiet corner overflow button. "New Pal" opens the create dialog; hidden Pals show from the section's options.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { palSections, palThreads, PAL_MARK_LABEL } from '../../../../packages/koko-client/src/pals.ts'
import { glyph, Icon } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { highlightRing } from '../kit/highlightRing.ts'
import { withAlpha } from '../kit/Switch.tsx'
import { ContextMenu, Menu, MenuItem, MenuLabel, MenuSeparator, muted, Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { pressRow } from '../shell/motion.ts'
import { accent, accentActive, INSET } from '../sidebar/rows.tsx'
import { iconGap, rowIndent } from '../sidebar/marks.tsx'
import { useApp } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { palMarkSummaryLabel, PalMarkSummaryRow, summarizePalMarks, usePalMark, usePalMarks } from './marks.tsx'
import { PalGroupsArea } from './GroupsSection.tsx'
import { PalAvatar } from './PalAvatar.tsx'
import { SectionToggle, usePalSectionOpen } from './SectionToggle.tsx'
import { commitStepPal, orderPals, usePalOrder } from './palOrder.ts'
import {
  beginPalDrag,
  consumePalDrag,
  endPalPending,
  registerPalCardNode,
  trackPalDrag,
  usePalDragState,
} from './palReorder.tsx'
import { leftSource } from '../drag/leave.ts'
import { askDeletePal, duplicatePal, openCreatePal, openPal, openPalOnboarding, openPalSettings, setPalFlags, setRemotePalThreadIds, usePals } from './store.ts'
import { ComputerFilter, PalsEmptyLine, PalTransferItems, RemotePalsList, useImportPal } from './transfer/ComputerPals.tsx'
import { computerChoices, newPalLabel, selectedChoice, showComputerFilter } from './transfer/logic.ts'
import { remotePalThreadIds, useComputerPals, useLocalComputerName, useRemotePals, useRemotePalsFeed } from './transfer/remote.ts'

const HIDE = glyph('eye-off')
const SHOW = glyph('eye')
const COLS = 4
/** Cards shown before "Show more" (2 rows of 4). */
const CARD_LIMIT = COLS * 2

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

function chunkRows<T>(items: readonly T[], size: number): T[][] {
  const rows: T[][] = []
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size))
  return rows
}

export function PalsSection() {
  const t = useTheme()
  const supported = usePals((s) => s.supported)
  const pals = usePals((s) => s.pals)
  const savedOrder = usePalOrder()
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
  const open = usePalSectionOpen('pals')
  // What the fold hides, for the header summary: the Pals the open section would show, on this computer or the chosen one.
  const remoteChoice = choice.machineId ? remotes.find((other) => other.machineId === choice.machineId) : undefined
  const foldedPals = open ? [] : remoteChoice ? (remoteChoice.pals ?? []) : showHidden ? [...sections.tiles, ...sections.rows, ...sections.hidden] : [...sections.tiles, ...sections.rows]
  const summary = summarizePalMarks(usePalMarks(foldedPals))
  if (supported !== true) return null
  const remote = remoteChoice
  const newLabel = newPalLabel(choice)
  const defaultCards = showHidden ? [...sections.tiles, ...sections.rows, ...sections.hidden] : [...sections.tiles, ...sections.rows]
  const allCards = orderPals(defaultCards, savedOrder)
  const allCardIds = allCards.map((pal) => pal.id)
  const shownCards = expanded ? allCards : allCards.slice(0, CARD_LIMIT)
  const rows = chunkRows(shownCards, COLS)
  const more = allCards.length - shownCards.length
  return (
    <div testId="pals-section" style={{ display: 'flex', flexDirection: 'column', paddingTop: 6, paddingBottom: 2 }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 28, paddingLeft: rowIndent(0) + INSET.paddingLeft, paddingRight: 6 + INSET.paddingRight, gap: iconGap }}>
        <SectionToggle section="pals" label="Pals" color={muted(t, 0.58)} summary={<PalMarkSummaryRow summary={summary} />} summaryLabel={palMarkSummaryLabel(summary)} />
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
      {open && remote && <RemotePalsList machineId={remote.machineId} name={remote.name} pals={remote.pals ?? []} />}
      {open && !remote && rows.length > 0 && (
        <div testId="pals-grid" style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: INSET.paddingLeft + 4, paddingRight: INSET.paddingRight + 4, paddingTop: 2, paddingBottom: 4 }}>
          {rows.map((row, rowIndex) => (
            <div key={rowIndex} style={{ display: 'flex', gap: 6, width: '100%' }}>
              {row.map((pal, colIndex) => {
                const index = rowIndex * COLS + colIndex
                return <PalCard key={pal.id} pal={pal} index={index} allIds={allCardIds} />
              })}
              {row.length < COLS && Array.from({ length: COLS - row.length }).map((_, idx) => (
                <div key={`pad-${idx}`} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }} />
              ))}
            </div>
          ))}
        </div>
      )}
      {open && !remote && (more > 0 || expanded) ? (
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
      {open && !remote && pals.length === 0 && !showComputerFilter(choices) && (
        <div style={{ display: 'flex', alignItems: 'center', height: 28, paddingLeft: rowIndent(0) + INSET.paddingLeft + 20 }}>
          <Label color={muted(t, 0.48)}>No Pals yet</Label>
        </div>
      )}
      {open && !remote && showComputerFilter(choices) && <PalsEmptyLine pals={pals} computer={localName} />}
      {!remote && pals.length > 0 && <PalGroupsArea />}
    </div>
  )
}

/** A compact, responsive Pal card for the 4-column sidebar grid: state-ringed avatar, crisp name, and drag-and-drop sorting. */
function PalCard({ pal, index, allIds }: { pal: Pal; index: number; allIds: readonly string[] }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const { renderer } = useGpuix()
  const menu = useRowMenu()
  const mark = usePalMark(pal)
  const selected = usePalSelected(pal)
  const { draggingId, targetId } = usePalDragState()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const name = pal.profile.name || 'Untitled Pal'
  const ring = mark === 'none' ? 'idle' : mark
  const isDragging = draggingId === pal.id
  const isDropTarget = targetId === pal.id
  const fill = isDropTarget
    ? withAlpha(t.link, dark ? 0.16 : 0.12)
    : selected
      ? accentActive(t)
      : hover || focused
        ? accent(t)
        : ink(t, dark ? 0.025 : 0.02)
  const borderColor = isDropTarget
    ? withAlpha(t.link, dark ? 0.72 : 0.65)
    : selected
      ? withAlpha(t.link, dark ? 0.52 : 0.44)
      : hover || focused
        ? ink(t, dark ? 0.13 : 0.12)
        : ink(t, dark ? 0.06 : 0.06)

  const reorder: PalReorderActions = {
    canMoveUp: index > 0,
    canMoveDown: index < allIds.length - 1,
    onMoveUp: () => commitStepPal(allIds, pal.id, -1),
    onMoveDown: () => commitStepPal(allIds, pal.id, 1),
  }

  return (
    <div style={{ position: 'relative', flexGrow: 1, flexBasis: 0, minWidth: 0 }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <div
        testId={`pal-card-${pal.id}`}
        ref={(el) => {
          menu.ref.current = el
          registerPalCardNode(pal.id, el)
        }}
        role="button"
        tabIndex={0}
        aria-label={[name, PAL_MARK_LABEL[mark], pal.pinned ? 'pinned' : '', pal.hidden ? 'hidden' : ''].filter(Boolean).join(', ')}
        aria-current={selected ? 'page' : undefined}
        onMouseDown={(e) => {
          const box = menu.ref.current ? renderer?.getElementBounds?.(menu.ref.current.id) ?? null : null
          beginPalDrag(pal, allIds, e, renderer, box)
        }}
        onMouseMove={(e) => trackPalDrag(e)}
        onMouseUp={() => endPalPending()}
        onMouseLeave={(e) => {
          if (!leftSource(e, renderer)) return
          trackPalDrag(e, true)
          endPalPending()
        }}
        onClick={() => {
          if (consumePalDrag(pal.id)) return
          void openPal(pal)
        }}
        onAuxClick={menu.onAuxClick}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(e) => {
          if (menu.onMenuKey(e)) return
          if (e.key === 'enter' || e.key === 'space') void openPal(pal)
        }}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 5,
          width: '100%',
          height: 68,
          paddingLeft: 4,
          paddingRight: 4,
          paddingTop: 6,
          paddingBottom: 5,
          borderRadius: 11,
          borderWidth: 1,
          borderColor,
          cursor: draggingId ? 'grabbing' : 'pointer',
          backgroundColor: fill,
          ...(focused ? { boxShadow: highlightRing(t) } : {}),
          ...(isDragging ? { opacity: 0.28 } : pal.hidden ? { opacity: 0.55 } : {}),
          ...pressRow(t, fill ?? accent(t)),
        }}
      >
        <PalAvatar pal={pal} size={28} ring={ring} />
        <Label
          color={selected ? t.text : t.textSecondary}
          size={11}
          lineHeight={14}
          weight={selected ? 600 : 500}
          truncate
          style={{ maxWidth: '100%', textAlign: 'center', pointerEvents: 'none' }}
        >
          {name}
        </Label>
      </div>
      {!draggingId && (hover || focused || !!menu.at) && (
        <div
          testId={`pal-card-more-${pal.id}`}
          role="button"
          tabIndex={0}
          aria-label={`${name} actions`}
          onClick={() => menu.below()}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') menu.below() }}
          style={{
            position: 'absolute',
            top: 3,
            right: 3,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 18,
            height: 18,
            borderRadius: 6,
            cursor: 'pointer',
            backgroundColor: dark ? 'rgba(20, 20, 22, 0.72)' : 'rgba(255, 255, 255, 0.85)',
            hover: { backgroundColor: dark ? 'rgba(38, 38, 42, 0.92)' : 'rgba(240, 240, 244, 0.96)' },
          }}
        >
          <Icon source={N.ellipsis} size={11} color={t.textSecondary} style={{ pointerEvents: 'none' }} />
        </div>
      )}
      {menu.at && <PalMenu at={menu.at} pal={pal} onClose={menu.close} reorder={reorder} />}
    </div>
  )
}

export interface PalReorderActions {
  canMoveUp: boolean
  canMoveDown: boolean
  onMoveUp: () => void
  onMoveDown: () => void
}

/** The menu every Pal row, tile and header shares. */
export function PalMenu({
  at,
  pal,
  onClose,
  priority,
  reorder,
}: {
  at: MenuAt
  pal: Pal
  onClose: () => void
  priority?: number
  reorder?: PalReorderActions
}) {
  return (
    <ContextMenu at={at} onClose={onClose} width={200} testId="pal-menu" priority={priority}>
      <PalMenuItems pal={pal} reorder={reorder} />
    </ContextMenu>
  )
}

export function PalMenuItems({ pal, open = true, reorder }: { pal: Pal; open?: boolean; reorder?: PalReorderActions }) {
  return (
    <>
      {open && <MenuItem id="open" testId="pal-menu-open" icon={N.arrowRight} label="Open" onSelect={() => void openPal(pal)} />}
      {reorder && (
        <>
          <MenuItem id="move-up" testId="pal-menu-move-up" icon={N.arrowUp} label="Move up" disabled={!reorder.canMoveUp} onSelect={reorder.onMoveUp} />
          <MenuItem id="move-down" testId="pal-menu-move-down" icon={N.arrowDown} label="Move down" disabled={!reorder.canMoveDown} onSelect={reorder.onMoveDown} />
        </>
      )}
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

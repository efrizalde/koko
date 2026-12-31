// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// The Pals sidebar across computers (#248, "Multi-computer list shape"): the computer filter (shown only while another
// computer publishes Pals; a dot marks a computer where a Pal waits on you), another computer's Pals in the same order as
// this computer's (pinned first, then by last activity, each with its last activity time), the empty states, and the Pal
// menu's package and move items.
import { useRef, useState } from 'react'
import { useGpuix, useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { palSections } from '../../../../../packages/koko-client/src/pals.ts'
import type { Pal } from '../../../../../packages/koko-client/src/types.ts'
import { glyph } from '../../icons.tsx'
import { IconButton } from '../../kit/IconButton.tsx'
import { highlightRing } from '../../kit/highlightRing.ts'
import { useMachines } from '../../machines/index.ts'
import { ContextMenu, Menu, MenuItem, MenuLabel, muted } from '../../nav/overlay.tsx'
import { N } from '../../nav/glyphs.ts'
import { pressRow } from '../../shell/motion.ts'
import { accent, INSET, resting } from '../../sidebar/rows.tsx'
import { iconGap, rowIndent } from '../../sidebar/marks.tsx'
import { Label, useTheme } from '../../ui.tsx'
import { PalMarkGlyph, usePalMark } from '../marks.tsx'
import { PalAvatarView } from '../PalAvatar.tsx'
import { activityAgo, emptyStateLine, palsEmptyState, type ComputerChoice } from './logic.ts'
import { openRemotePal, selectComputer } from './remote.ts'
import { askExportPal, askMovePal, inspectPalPackageFile } from './store.ts'

/** A Pal leaves as a package file, and moves to another computer: neither is a thread export or a fork. */
const EXPORT_PAL = glyph('file-zip')
const MOVE_PAL = glyph('computer')

/** The computer whose Pals the list shows, as a small menu beside the section title. */
export function ComputerFilter({ choices, choice }: { choices: readonly ComputerChoice[]; choice: ComputerChoice }) {
  const t = useTheme()
  const waitingElsewhere = choices.some((other) => other.waiting && other.machineId !== choice.machineId)
  return (
    <Menu
      align="start"
      minWidth={200}
      testId="pals-computer-filter"
      trigger={() => (
        <div
          role="button"
          tabIndex={0}
          aria-label={`Pals on ${choice.name}${waitingElsewhere ? ', a Pal on another computer waits for you' : ''}`}
          testId="pals-computer-filter-button"
          style={{ display: 'flex', alignItems: 'center', gap: 4, height: 22, paddingLeft: 6, paddingRight: 4, borderRadius: 6, cursor: 'pointer', maxWidth: 140, hover: { backgroundColor: accent(t) } }}
        >
          <Label color={muted(t, 0.7)} size={12} truncate>{choice.name}</Label>
          {waitingElsewhere && <PalMarkGlyph mark="waiting" />}
        </div>
      )}
    >
      <MenuLabel>Show Pals on</MenuLabel>
      {choices.map((option) => (
        <MenuItem
          key={option.machineId ?? 'local'}
          id={`computer-${option.machineId ?? 'local'}`}
          testId={`pals-computer-${option.machineId ?? 'local'}`}
          icon={N.laptop}
          label={option.name}
          detail={option.waiting ? 'Waiting for you' : String(option.count)}
          checked={option.machineId === choice.machineId}
          onSelect={() => selectComputer(option.machineId)}
        />
      ))}
    </Menu>
  )
}

/** Choose a `.kokopal` file and open its inspect sheet for the selected computer. */
export function useImportPal(machineId: string | null): () => void {
  const renderer = useGpuixRequired()
  return () => {
    void (async () => {
      const paths = await renderer.promptForPaths?.({ files: true, multiple: false, prompt: 'Import' })
      const path = paths?.[0]
      if (path) await inspectPalPackageFile(path, machineId)
    })()
  }
}

/** The Pal menu's package and move items, for a Pal on `machineId` (`null` is this computer). */
export function PalTransferItems({ pal, machineId = null }: { pal: Pal; machineId?: string | null }) {
  const machines = useMachines()
  const networked = machines.filter((machine) => machine.member || machine.isLocal).length > 1
  return (
    <>
      <MenuItem id="export" testId="pal-menu-export" icon={EXPORT_PAL} label="Export…" onSelect={() => askExportPal(pal, machineId)} />
      {networked && !pal.built_in && <MenuItem id="move" testId="pal-menu-move" icon={MOVE_PAL} label="Move to computer…" onSelect={() => askMovePal(pal, machineId)} />}
    </>
  )
}

/** Why a computer's list is empty. */
export function PalsEmptyLine({ pals, computer }: { pals: readonly Pal[]; computer: string }) {
  const t = useTheme()
  const state = palsEmptyState(pals)
  if (!state) return null
  const builtIn = pals.find((pal) => pal.built_in)?.profile.name
  return (
    <div testId="pals-empty" style={{ display: 'flex', alignItems: 'center', height: 28, paddingLeft: rowIndent(0) + INSET.paddingLeft + 20 }}>
      <Label color={muted(t, 0.48)} truncate>{emptyStateLine(state, computer, builtIn)}</Label>
    </div>
  )
}

/** Another computer's Pals: pinned first, then by last activity, each opening its conversation there. */
export function RemotePalsList({ machineId, name, pals }: { machineId: string; name: string; pals: readonly Pal[] }) {
  const sections = palSections(pals)
  const rows = [...sections.tiles, ...sections.rows]
  return (
    <>
      {rows.map((pal) => <RemotePalRow key={pal.id} machineId={machineId} pal={pal} />)}
      {rows.length === 0 || rows.every((pal) => pal.built_in) ? <PalsEmptyLine pals={pals} computer={name} /> : null}
    </>
  )
}

function RemotePalRow({ machineId, pal }: { machineId: string; pal: Pal }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const { renderer } = useGpuix()
  const ref = useRef<PublicInstance | null>(null)
  const below = () => {
    const bounds = ref.current ? renderer?.getElementBounds?.(ref.current.id) : null
    setMenuAt({ x: bounds?.x ?? 0, y: (bounds?.y ?? 0) + (bounds?.height ?? 0) })
  }
  const name = pal.profile.name || 'Untitled Pal'
  const mark = usePalMark(pal)
  const ago = activityAgo(pal.last_activity_at ?? pal.created_at)
  const fill = hover || focused || menuAt ? accent(t) : undefined
  return (
    <div style={{ paddingTop: 2, ...INSET }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <div style={{ position: 'relative' }}>
        <div
          testId={`remote-pal-row-${pal.id}`}
          ref={(el) => { ref.current = el }}
          role="button"
          tabIndex={0}
          aria-label={[name, pal.pinned ? 'pinned' : '', mark === 'waiting' ? 'waiting for you' : mark === 'working' ? 'working' : '', ago ? `active ${ago} ago` : ''].filter(Boolean).join(', ')}
          onClick={() => void openRemotePal(machineId, pal)}
          onAuxClick={(e: { isRightClick?: boolean; button?: number; x?: number; y?: number }) => {
            if (e.isRightClick || e.button === 2) setMenuAt({ x: e.x ?? 0, y: e.y ?? 0 })
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if ((e.key === 'f10' && e.modifiers?.shift) || e.key === 'contextmenu') { below(); return }
            if (e.key === 'enter' || e.key === 'space') void openRemotePal(machineId, pal)
          }}
          style={{
            display: 'flex', alignItems: 'center', gap: iconGap + 2, height: 28, paddingLeft: rowIndent(0) - 1, paddingRight: 30,
            borderRadius: 8, cursor: 'pointer', backgroundColor: fill,
            ...(focused ? { boxShadow: highlightRing(t) } : {}),
            ...pressRow(t, fill ?? accent(t)),
          }}
        >
          <PalAvatarView avatar={pal.profile.avatar} name={name} seed={pal.id} hue={pal.profile.hue ?? null} size={18} />
          <Label color={resting(t)} truncate style={{ flexGrow: 1 }}>{name}</Label>
          {mark !== 'none' && <PalMarkGlyph mark={mark} />}
        </div>
        <div style={{ position: 'absolute', top: 0, bottom: 0, right: 2, display: 'flex', alignItems: 'center' }}>
          {hover || focused || menuAt
            ? <IconButton icon={N.ellipsis} label={`${name} actions`} size="sm" glyph={15} testId={`remote-pal-row-more-${pal.id}`} onClick={below} />
            : <Label color={muted(t, 0.5)} size={11} style={{ paddingRight: 4, pointerEvents: 'none' }}>{ago}</Label>}
        </div>
      </div>
      {menuAt && (
        <ContextMenu at={menuAt} onClose={() => setMenuAt(null)} width={200} testId="remote-pal-menu">
          <MenuItem id="open" icon={N.arrowRight} label="Open" onSelect={() => void openRemotePal(machineId, pal)} />
          <PalTransferItems pal={pal} machineId={machineId} />
        </ContextMenu>
      )}
    </div>
  )
}

// Pal group chats in the sidebar (#248 §3): a Groups area under the Pals, one row per group with its Pals' avatars stacked,
// a dot while the Pals are talking, and a menu (open, settings, delete) from a right-click or the overflow button.
import { useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import type { Pal, PalGroup } from '../../../../packages/koko-client/src/types.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { highlightRing } from '../kit/highlightRing.ts'
import { ContextMenu, MenuItem, MenuSeparator, muted, Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { pressRow } from '../shell/motion.ts'
import { accent, accentActive, INSET, resting } from '../sidebar/rows.tsx'
import { iconGap, rowIndent } from '../sidebar/marks.tsx'
import { Label, useTheme } from '../ui.tsx'
import { askDeleteGroup, openCreateGroup, openGroup, useGroups, useGroupsUi } from './groups.ts'
import { PalAvatar } from './PalAvatar.tsx'
import { SectionToggle, usePalSectionOpen } from './SectionToggle.tsx'
import { usePals } from './store.ts'

export function PalGroupsArea() {
  const t = useTheme()
  const supported = useGroups((s) => s.supported)
  const groups = useGroups((s) => s.groups)
  const open = usePalSectionOpen('groups')
  if (supported !== true) return null
  // The dot a group row shows while its Pals talk, kept on the header while the section is folded.
  const talking = open ? 0 : groups.filter((group) => group.round).length
  return (
    <div testId="pal-groups" style={{ display: 'flex', flexDirection: 'column', paddingTop: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 28, paddingLeft: rowIndent(0) + INSET.paddingLeft, paddingRight: 6 + INSET.paddingRight, gap: iconGap }}>
        <SectionToggle
          section="groups"
          label="Groups"
          color={muted(t, 0.5)}
          size={12}
          summary={talking > 0 ? (
            <div testId="groups-section-summary" style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 2, pointerEvents: 'none' }}>
              <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: t.link, flexShrink: 0 }} />
              {talking > 1 ? <Label color={muted(t, 0.72)} size={11} weight={600} style={{ pointerEvents: 'none' }}>{String(talking)}</Label> : null}
            </div>
          ) : undefined}
          summaryLabel={talking > 0 ? (talking === 1 ? '1 group with Pals talking' : `${talking} groups with Pals talking`) : undefined}
        />
        <div style={{ flexGrow: 1 }} />
        <Tip label="New group" side="bottom">
          <IconButton icon={N.plus} label="New group" size="sm" glyph={14} testId="pal-groups-new" onClick={openCreateGroup} />
        </Tip>
      </div>
      {open && groups.map((group) => <GroupRow key={group.id} group={group} />)}
      {open && groups.length === 0 && (
        <div style={{ display: 'flex', alignItems: 'center', height: 26, paddingLeft: rowIndent(0) + INSET.paddingLeft + 20 }}>
          <Label color={muted(t, 0.48)} size={12}>Chat with several Pals at once</Label>
        </div>
      )}
    </div>
  )
}

/** Up to three member avatars, overlapping cleanly with subtle separation rings. */
export function GroupAvatars({ group, size = 18 }: { group: PalGroup; size?: number }) {
  const t = useTheme()
  const pals = usePals((s) => s.pals)
  const members = group.members.map((member) => pals.find((pal) => pal.id === member.pal_id)).filter((pal): pal is Pal => !!pal).slice(0, 3)
  const ring = size >= 36 ? 2 : 1.5
  const outer = size + ring * 2
  const step = Math.round(outer * 0.62)
  const width = members.length ? outer + step * (members.length - 1) : outer
  return (
    <div style={{ position: 'relative', display: 'flex', width, height: outer, flexShrink: 0 }}>
      {members.map((pal, i) => (
        <div
          key={pal.id}
          style={{
            position: 'absolute',
            top: 0,
            left: i * step,
            display: 'flex',
            width: outer,
            height: outer,
            borderRadius: outer / 2,
            borderWidth: ring,
            borderColor: t.surface,
            backgroundColor: t.surface,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <PalAvatar pal={pal} size={size} />
        </div>
      ))}
    </div>
  )
}

function GroupRow({ group }: { group: PalGroup }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const selected = useGroupsUi((s) => s.open?.groupId === group.id)
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const ref = useRef<PublicInstance | null>(null)
  const below = () => {
    const bounds = ref.current ? renderer?.getElementBounds?.(ref.current.id) : null
    setMenuAt({ x: bounds?.x ?? 0, y: (bounds?.y ?? 0) + (bounds?.height ?? 0) })
  }
  const reveal = hover || focused || !!menuAt
  const fill = selected ? accentActive(t) : reveal ? accent(t) : undefined
  const talking = !!group.round
  return (
    <div style={{ paddingTop: 2, ...INSET }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <div style={{ position: 'relative' }}>
        <div
          testId={`pal-group-row-${group.id}`}
          ref={(el) => { ref.current = el }}
          role="button"
          tabIndex={0}
          aria-label={talking ? `${group.name}, Pals are talking` : group.name}
          aria-current={selected ? 'page' : undefined}
          onClick={() => openGroup(group.id)}
          onAuxClick={(e: { isRightClick?: boolean; button?: number; x?: number; y?: number }) => {
            if (e.isRightClick || e.button === 2) setMenuAt({ x: e.x ?? 0, y: e.y ?? 0 })
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if ((e.key === 'f10' && e.modifiers?.shift) || e.key === 'contextmenu') below()
            else if (e.key === 'enter' || e.key === 'space') openGroup(group.id)
          }}
          style={{
            display: 'flex', alignItems: 'center', gap: iconGap + 2, height: 28, paddingLeft: rowIndent(0) - 1, paddingRight: 30,
            borderRadius: 8, cursor: 'pointer', backgroundColor: fill,
            ...(focused ? { boxShadow: highlightRing(t) } : {}),
            ...pressRow(t, fill ?? accent(t)),
          }}
        >
          <GroupAvatars group={group} />
          <Label color={selected ? t.text : resting(t)} truncate style={{ flexGrow: 1 }}>{group.name}</Label>
        </div>
        <div style={{ position: 'absolute', top: 0, bottom: 0, right: 2, display: 'flex', alignItems: 'center' }}>
          {reveal
            ? <IconButton icon={N.ellipsis} motion="fileActions" label={`${group.name} actions`} size="sm" glyph={15} testId={`pal-group-row-more-${group.id}`} onClick={below} />
            : talking
              ? <div style={{ display: 'flex', width: 24, justifyContent: 'center', pointerEvents: 'none' }}><div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: t.link }} /></div>
              : null}
        </div>
      </div>
      {menuAt && (
        <ContextMenu at={menuAt} onClose={() => setMenuAt(null)} width={190} testId="pal-group-menu">
          <MenuItem id="open" testId="pal-group-menu-open" icon={N.arrowRight} label="Open" onSelect={() => openGroup(group.id)} />
          <MenuItem id="settings" testId="pal-group-menu-settings" icon={N.settings} label="Settings" onSelect={() => openGroup(group.id, 'settings')} />
          <MenuSeparator />
          <MenuItem id="delete" testId="pal-group-menu-delete" icon={N.trash} label="Delete…" destructive onSelect={() => askDeleteGroup(group.id)} />
        </ContextMenu>
      )}
    </div>
  )
}

// The model picker's harness rail (#249): Favorites at the top, then one row per agent account, each a mark and its name. The
// selected row is the kit's accent-tint pill, like every other selection. It scrolls instead of growing, so the popover keeps
// one size whichever agent is selected and however many are installed (a new one, such as Grok Build, is just another row).
import { memo, useMemo, useState } from 'react'
import { nextTabIndex, type PickerTab } from '@/lib/accountUi'
import { PROVIDER_LABEL } from '@/lib/format'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { Tip } from '../nav/overlay.tsx'
import { useAcpIcons } from '../settings/acpIcons.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { G } from './glyphs.ts'
import { A } from '../motion/actionGlyphs.ts'

export const RAIL_WIDTH = 152
const ROW_HEIGHT = 30
const ROW_RADIUS = 6.4

type AccountTab = Extract<PickerTab, { type: 'account' }>

/** What a row says: "Favorites", or the agent / account name the tab carries. */
export const railLabel = (tab: PickerTab): string => (tab.type === 'starred' ? 'Favorites' : tab.rail || PROVIDER_LABEL[tab.kind as keyof typeof PROVIDER_LABEL] || tab.kind)

export const ModelRail = memo(function ModelRail({
  tabs,
  busy,
  onStarred,
  onAccount,
  onAddProvider,
  bordered = true,
  tipPriority,
}: {
  tabs: PickerTab[]
  busy: boolean
  onStarred: () => void
  onAccount: (tab: AccountTab) => void
  onAddProvider: () => void
  /** A hairline on the right edge, where the pane begins. */
  bordered?: boolean
  tipPriority?: number
}) {
  const controls = useControls()
  const registryIds = useMemo(
    () => tabs.flatMap((tab) => (tab.type === 'account' && tab.registryId ? [tab.registryId] : [])),
    [tabs],
  )
  const acpIcons = useAcpIcons(registryIds)
  const select = (tab: PickerTab) => {
    if (tab.type === 'starred') onStarred()
    else if (!tab.disabled) onAccount(tab)
  }
  const selectedAt = tabs.findIndex((tab) => tab.selected)
  // ↑/↓ (and ←/→) move to the neighbouring enabled row and select it, as the tab strip did.
  const step = (from: number, by: 1 | -1) => {
    const next = nextTabIndex(tabs as never, from, by)
    const tab = tabs[next]
    if (tab && next !== from) select(tab)
  }
  const [first, ...rest] = tabs
  const row = (tab: PickerTab, at: number) => (
    <RailRow key={tab.key} tab={tab} iconSvg={tab.type === 'account' && tab.registryId ? acpIcons[tab.registryId] : undefined} dimmed={tab.type === 'account' && (tab.disabled || tab.notSetUp || (tab.needsSignIn && !tab.selected) || (busy && !tab.selected))} focusable={at === Math.max(0, selectedAt)} onSelect={select} onStep={step} at={at} tipPriority={tipPriority} />
  )
  const divider = <div style={{ height: 1, marginTop: 4, marginBottom: 4, marginLeft: 6, marginRight: 6, flexShrink: 0, backgroundColor: controls.ink(0.07) }} />
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: RAIL_WIDTH, minHeight: 0, padding: 6, gap: 2, ...(bordered ? { borderRightWidth: 1, borderColor: controls.ink(0.07) } : {}) }}>
      <div testId="model-tabs" role="tablist" aria-orientation="vertical" style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minHeight: 0 }}>
        {first && row(first, 0)}
        {divider}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minHeight: 0, overflowY: 'scroll' }}>{rest.map((tab, i) => row(tab, i + 1))}</div>
      </div>
      {divider}
      <Button testId="model-add-provider" variant="ghost" icon={A.addProvider} motion="addProvider" block onClick={onAddProvider}
        style={{ height: ROW_HEIGHT, justifyContent: 'flex-start', paddingLeft: 8, gap: 8, borderRadius: ROW_RADIUS }}>
        Add Provider
      </Button>
    </div>
  )
})

// A row that isn't ready says so before it is clicked (#313): an agent that isn't installed is dimmed, and one that needs a
// sign-in or a key is dimmed with the short reason under its name, like the mobile provider sheet. Clicking either still opens
// its setup or sign-in, and both stay in the tab order.
const RailRow = memo(function RailRow({
  tab,
  iconSvg,
  at,
  dimmed,
  focusable,
  onSelect,
  onStep,
  tipPriority,
}: {
  tab: PickerTab
  iconSvg?: string
  at: number
  dimmed: boolean
  focusable: boolean
  onSelect: (tab: PickerTab) => void
  onStep: (from: number, by: 1 | -1) => void
  tipPriority?: number
}) {
  const t = useTheme()
  const controls = useControls()
  const label = railLabel(tab)
  const reason = tab.type === 'account' && tab.needsSignIn && !tab.notSetUp
    ? tab.acpFix === 'add_key' ? 'Needs API key' : tab.signedOutOn ? `Signed out on ${tab.signedOutOn}` : 'Signed out'
    : null
  const selected = tab.selected
  const color = selected ? controls.accentFg : t.textSecondary
  const hint = tab.type === 'account' && tab.tooltip !== label ? tab.tooltip : null
  const body = (
    <div
      testId={`model-tab-${tab.key}`}
      role="tab"
      aria-selected={selected}
      aria-label={tab.type === 'account' ? tab.ariaLabel : 'Favorites'}
      tabIndex={focusable ? 0 : -1}
      onClick={() => onSelect(tab)}
      onKeyDown={(event) => {
        if (event.key === 'enter' || event.key === 'space') onSelect(tab)
        else if (event.key === 'down' || event.key === 'right') onStep(at, 1)
        else if (event.key === 'up' || event.key === 'left') onStep(at, -1)
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        // Inside a tooltip's row wrapper the row grows to the rail's width; directly in the column it already stretches.
        ...(hint ? { flexGrow: 1 } : {}),
        flexShrink: 0,
        minWidth: 0,
        height: reason ? 44 : ROW_HEIGHT,
        paddingLeft: 8,
        paddingRight: 8,
        borderRadius: ROW_RADIUS,
        cursor: 'pointer',
        ...(dimmed ? { opacity: 0.55 } : {}),
        ...(selected ? { backgroundColor: controls.chip.selBg } : {}),
        hover: { backgroundColor: selected ? controls.primary.hover : controls.ghost.hover },
      }}
    >
      <div style={{ display: 'flex', width: 14, height: 14, flexShrink: 0, alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
        {tab.type === 'starred'
          ? <Icon source={selected ? G.starFilled : G.star} size={14} color={selected ? t.v('--color-accent-yellow') : t.textSecondary} />
          : iconSvg
            ? <svg source={iconSvg} style={{ width: 14, height: 14, flexShrink: 0, color, pointerEvents: 'none' }} />
            : <ProviderMark kind={tab.kind} size={14} />}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, pointerEvents: 'none' }}>
        <Label color={color} weight={500} lineHeight={18} truncate>
          {label}
        </Label>
        {reason ? (
          <Label color={t.textSecondary} size={11} lineHeight={14} truncate>
            {reason}
          </Label>
        ) : null}
      </div>
    </div>
  )
  return hint ? (
    <Tip label={hint} side="right" size={reason ? 44 : ROW_HEIGHT} priority={tipPriority}>
      {body}
    </Tip>
  ) : (
    body
  )
})

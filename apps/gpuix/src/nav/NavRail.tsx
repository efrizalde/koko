// The app rail (`views/NavRail.tsx` + `views/RailUsage.tsx`): Home, Notes,
// Tasks, Pull requests and Usage under one sliding pill, then the plan-usage
// rings and Settings at the foot. Every button has a tooltip on the right.
import { useSettings, useSettingsConnection } from '../settings/store.ts'
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { useTasks } from '../tasks/store.ts'
import { useEffect, useState } from 'react'
import {
  PROVIDER_NAMES,
  bindingLimit,
  limitFillPercent,
  limitLabel,
  limitPace,
  limitPaceTickPercent,
  limitScreenReaderText,
  limitTone,
  limitUsageLabel,
  limitUsageScreenReaderText,
  limitUsed,
  limitsStale,
  resetLabel,
  resetSinceReading,
  staleFix,
  staleReason,
  updatedAgo,
  windowLabel,
} from '@/lib/providerUsage'
import { useLimitFillMode } from '../usage/fillMode.ts'
import type { ProviderKind, ProviderLimits } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import type { Theme } from '../theme.ts'
import { N } from './glyphs.ts'
import { goPage } from './history.ts'
import { askLimits } from './live.ts'
import { popoverStyle, PopupLayer } from '../composer/Menu.tsx'
import { muted, Tip } from './overlay.tsx'
import { useHover } from '../kit/hover.tsx'
import { getNav, setNav, useNav, type Page } from './store.ts'
import { chordCaps, useCommandChord } from './keybindings.ts'
import { openSettingsTab } from '../settings/SettingsScreen.tsx'
import { resolveAction } from '../problems/actions.ts'
import { showDialog } from '../dialogs/store.ts'
import { RailUpdateButton } from '../platform/UpdateSurface.tsx'
import { CardAccounts, useCardRefresh } from '../usage/CardAccounts.tsx'
import { AccountDot } from '../usage/AccountMark.tsx'
import { useAccountsEverywhere, type UnifiedView } from '../accounts/store.ts'
import { railEntries, type RailEntry } from '../accounts/unified.ts'
import { signInOn } from '../accounts/actions.ts'
import { useIconMotion, type IconMotion } from '../motion/iconMotion.ts'
import { pressTransform } from '../motion/press.ts'
import { DURATION, EASE } from '../motion/kit.tsx'
import { ringArc, ringValue } from '../motion/success.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { fadeTo, pressRow } from '../shell/motion.ts'
import { RailSpaces, useRailSpacesVisible } from '../spaces/RailSpaces.tsx'

const RAIL = 52
const RAIL_ITEMS: { page: Page; icon: string; motion: IconMotion; label: string }[] = [
  { page: 'home', icon: N.home, motion: 'home', label: 'Home' },
  { page: 'notes', icon: N.note, motion: 'notes', label: 'Notes' },
  { page: 'tasks', icon: N.tasks, motion: 'tasks', label: 'Tasks' },
  { page: 'schedules', icon: N.schedules, motion: 'schedules', label: 'Schedules' },
  { page: 'pulls', icon: N.pullRequest, motion: 'pulls', label: 'Pull requests' },
  { page: 'usage', icon: N.usage, motion: 'usage', label: 'Usage' },
]

/** `--app-rail-idle` / `--app-rail-hover` / `--app-rail-active` (`kit.css:131-133`). */
const railIdle = (t: Theme) => ink(t, 0.62)
const railHover = (t: Theme) => ink(t, 0.06)
const railActive = (t: Theme) => ink(t, 0.1)

/** A button and the gap under it: the pill travels one step per destination. */
const STEP = 42

export function NavRail() {
  const page = useNav((s) => s.page)
  const settingsOpen = useNav((s) => s.settingsOpen)
  const t = useTheme()
  const destination = settingsOpen ? null : page
  const index = RAIL_ITEMS.findIndex((item) => item.page === destination)
  // ⌘1…⌘5 and the other shortcuts jump; a click slides (`keyboardNav` is cleared by any press).
  const keyboard = useNav((s) => s.keyboardNav)
  const jump = REDUCED_MOTION || keyboard
  const spacesShown = useRailSpacesVisible()
  const settingsChord = useCommandChord('open-settings')
  return (
    // A cached island sized by its row (`cache="fill"`, native/README.md).
    // Empty rail space drags the window; the button groups do not (desktop `NavRail`).
    <div {...FILL_ISLAND} windowDrag style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: RAIL, flexShrink: 0, paddingBottom: 12 - 8 }}>
      <div windowDrag={false} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6, position: 'relative' }}>
        {/* One sliding pill marks the active destination (`t-tabs-pill`, 250 ms smooth-out). It sits in the first destination's slot
            and is moved by paint (`paintTransform`): no layout or render per frame, where the old `top` tween re-laid out the window. */}
        <div
          paintTransform={PATCHED_NATIVE ? { initial: false, animate: { translateY: Math.max(index, 0) * STEP, opacity: index < 0 ? 0 : 1 }, transition: { duration: jump ? 0 : DURATION.fast, ease: [...EASE.smoothOut] } } : undefined}
          style={{ position: 'absolute', left: 0, top: 6, width: 36, height: 36, borderRadius: 10, backgroundColor: railActive(t), pointerEvents: 'none', ...(PATCHED_NATIVE ? {} : { top: 6 + Math.max(index, 0) * STEP, opacity: index < 0 ? 0 : 1 }) }}
        />
        {RAIL_ITEMS.map((item) => (
          <RailButton key={item.page} icon={item.icon} motion={item.motion} label={item.label} active={item.page === destination} onClick={() => {
            if (item.page === 'usage') setNav({ usageTab: 'usage' })
            goPage(item.page)
          }} testId={`rail-${item.page}`} />
        ))}
      </div>
      {spacesShown ? <RailSpaces /> : <div style={{ flexGrow: 1 }} />}
      <div windowDrag={false} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
        <RailUsage />
        <RailUpdateButton />
        <RailButton
          icon={N.settings}
          motion="settings"
          label="Settings"
          shortcut={settingsChord ? chordCaps(settingsChord) : undefined}
          active={settingsOpen}
          activeFill
          onClick={() => setNav({ settingsOpen: !getNav().settingsOpen })}
          testId="rail-settings"
        />
      </div>
    </div>
  )
}

function RailButton({
  icon,
  motion,
  label,
  shortcut,
  active,
  activeFill,
  onClick,
  testId,
}: {
  icon: string
  motion: IconMotion
  label: string
  shortcut?: string[]
  active: boolean
  activeFill?: boolean
  onClick: () => void
  testId: string
}) {
  const t = useTheme()
  const iconMotionTransform = useIconMotion()
  const [hover, setHover] = useState(false)
  return (
    <Tip label={label} shortcut={shortcut} side="right" sideOffset={6} size={36}>
      <div
        testId={testId}
        role="button"
        aria-label={label}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={onClick}
        paintTransform={iconMotionTransform && pressTransform()}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 36,
          height: 36,
          position: 'relative',
          borderRadius: 10,
          cursor: 'pointer',
          ...(active && activeFill ? { backgroundColor: railActive(t) } : {}),
          ...(active ? {} : { hover: { backgroundColor: railHover(t) } }),
        }}
      >
        <Icon source={icon} size={18} color={active || hover ? t.text : railIdle(t)} paintTransform={iconMotionTransform?.(motion, hover || active)} />
        {testId === 'rail-tasks' && <TasksReviewDot />}
      </div>
    </Tip>
  )
}

function TasksReviewDot() {
  const t = useTheme()
  const needsReview = useTasks((s) => Object.values(s.tasks).some((task) => task.status === 'needs_review'))
  return needsReview ? <div testId="tasks-review-dot" style={{ position: 'absolute', right: 5, top: 5, width: 5, height: 5, borderRadius: 3, backgroundColor: t.taskReview, pointerEvents: 'none' }} /> : null
}

// ---- plan usage rings ----

type Limit = ProviderLimits['limits'][number]

const ring = { size: 24, radius: 10.25, strokeWidth: 2 }

function railWindows(limits: readonly Limit[], now: number) {
  const session = limits.filter(limit => windowLabel(limit) === '5h')
  const weekly = limits.filter(limit => windowLabel(limit) === 'Weekly')
  const used = (group: readonly Limit[]) => bindingLimit(group, now)?.used ?? null
  if (!session.length && !weekly.length) return [{ half: undefined, label: '', used: used(limits) }]
  return [
    { half: 'top' as const, label: '5h', used: used(session) },
    { half: 'bottom' as const, label: 'Weekly', used: used(weekly) },
  ]
}

function toneColor(t: Theme, tone: ReturnType<typeof limitTone>) {
  return tone === 'critical' ? t.v('--destructive') : tone === 'warning' ? t.warning : ink(t, 0.62)
}

/** One ring per agent, filled by the reader's chosen direction for each window, read on whichever machine has it;
 *  hovering opens its card. */
function RailUsage() {
  useSettingsConnection()
  const { settings } = useSettings()
  const own = useNav((s) => s.limits)
  const view = useAccountsEverywhere()
  // One shared card (`RailUsage.tsx`: 80 ms open, 100 ms close): moving to the next ring carries it over
  // without replaying it. The controller keeps one card visible app-wide and applies every leave.
  const { ctl, state } = useHover<ProviderKind>({ delay: 80, closeDelay: 100, hoverable: true })
  const now = Date.now()
  const glance = railEntries(view.groups, own, view.primaryId).filter(rail => !settings?.usage?.untracked_providers?.includes(rail.kind))
  if (glance.length === 0) return null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
      {glance.map((rail) => (
        <UsageRing
          key={rail.kind}
          rail={rail}
          view={view}
          now={now}
          open={state.active === rail.kind}
          instant={state.instant}
          onEnter={() => ctl.enter(rail.kind)}
          onLeave={() => ctl.leave(rail.kind)}
          onCardEnter={() => ctl.popupEnter()}
          onCardLeave={() => ctl.popupLeave()}
        />
      ))}
    </div>
  )
}

function UsageRing({
  rail,
  view,
  now,
  open,
  onEnter,
  onLeave,
  onCardEnter,
  onCardLeave,
  instant,
}: {
  rail: RailEntry
  view: UnifiedView
  instant: boolean
  now: number
  open: boolean
  onEnter: () => void
  onLeave: () => void
  onCardEnter: () => void
  onCardLeave: () => void
}) {
  const t = useTheme()
  const entry = rail.entry
  const fillMode = useLimitFillMode()
  const windows = railWindows(entry.limits, now)
  const stale = windows.every(w => w.used === null) || limitsStale(entry, now)
  const description = windows.map(({ label, used }) =>
    [label, used === null ? 'unavailable' : limitScreenReaderText(used)].filter(Boolean).join(' ')
  ).join(', ')
  const dim = fadeTo(stale ? 0.5 : 1)
  return (
    <div style={{ display: 'flex', position: 'relative' }}>
      <div
        testId={`rail-usage-${rail.kind}`}
        aria-label={`${PROVIDER_NAMES[rail.kind] ?? rail.kind}: ${description}`}
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        onClick={() => { setNav({ usageTab: 'limits' }); goPage('usage') }}
        paintTransform={pressTransform()}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 36,
          height: 36,
          borderRadius: 10,
          cursor: 'pointer',
          ...(open ? { backgroundColor: railHover(t) } : {}),
          hover: { backgroundColor: railHover(t) },
        }}
      >
        <div paintTransform={dim.paintTransform} style={{ position: 'relative', width: 24, height: 24, pointerEvents: 'none', ...dim.style }}>
          {windows.map(({ half, used }) => {
            const fill = limitFillPercent(used, fillMode) ?? 0
            const track = ringArc({ ...ring, half, fraction: 1 })
            const arc = ringValue({ ...ring, half, fraction: fill / 100, drawIn: true })
            const layer = { position: 'absolute', left: 0, top: 0, width: 24, height: 24, pointerEvents: 'none' } as const
            return (
              <div key={half ?? 'full'} style={layer}>
                <svg source={track.source} style={{ ...layer, color: ink(t, 0.12) }} />
                {fill > 0 && <svg {...arc} style={{ ...layer, color: toneColor(t, limitTone(used)) }} />}
              </div>
            )
          })}
          <div style={{ position: 'absolute', left: 0, top: 0, width: 24, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
            <ProviderMark kind={rail.kind} size={11} />
          </div>
          <DefaultDot color={rail.account?.color} />
        </div>
      </div>
      {open && (
        // `PopoverPopup` (250 ms smooth-out, drifting from the ring's side); moving to
        // the next ring carries the card over without replaying it.
        <PopupLayer
          still={instant}
          side="right"
          align="end"
          sideOffset={8}
          onMouseEnter={onCardEnter}
          onMouseLeave={onCardLeave}
          style={{ ...popoverStyle(t), display: 'flex', flexDirection: 'column', width: 300, padding: 14, gap: 14 }}
        >
          <UsageCard rail={rail} view={view} />
        </PopupLayer>
      )}
    </div>
  )
}

/** A colored default account also wears its dot beside the ring (`DefaultRing`). */
function DefaultDot({ color }: { color?: string }) {
  return color ? <div style={{ position: 'absolute', right: -4, top: -4, pointerEvents: 'none' }}><AccountDot color={color} /></div> : null
}

/** A clickable row of the usage card: padded and pulled back by the same amount, so the text does not move and a held row has a body to darken. */
const cardRow = { cursor: 'pointer', borderRadius: 6, paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, marginLeft: -6, marginRight: -6, marginTop: -2, marginBottom: -2 } as const

const TABULAR = { fontVariantNumeric: 'tabular-nums' } as never

/** Cells in a limit's meter: a segmented bar reads as an allowance being spent rather than a progress bar. */
const SEGMENTS = 20

/** When a limit refills, short enough to sit beside its name: "2h 14m", "Fri 3:00 PM", "Dec 24", "now". */
function refillsAt(limit: Limit, now: number): string | null {
  // A window that reset after its reading says so in place of its meter; the reset time would only repeat it.
  if (resetSinceReading(limit, now)) return null
  const text = resetLabel(limit, now)
  if (!text) return null
  return text.startsWith('Resets in ') ? text.slice('Resets in '.length) : text.startsWith('Resets ') ? text.slice('Resets '.length) : text
}

/** An agent's accounts and its default account's limits (`AccountsUsageCard`). Opening re-reads them.
 *  Each limit says one thing big, how much is left, with when it refills beside its name; the header says how fresh that is. */
function UsageCard({ rail, view }: { rail: RailEntry; view: UnifiedView }) {
  const t = useTheme()
  const { entry, kind, account } = rail
  const refreshing = useNav((s) => s.limitsRefreshing.includes(kind))
  const now = Date.now()
  useEffect(() => {
    askLimits(true)
  }, [kind])
  useCardRefresh(kind, view)
  const name = PROVIDER_NAMES[kind] ?? kind
  // The header carries the age; a stale card adds only why, below the limits.
  const reason = refreshing ? null : staleReason(entry, now)
  // A sign-in that lapsed is fixed on the machine the limits were read from.
  const away = rail.machineId !== view.primaryId ? view.machines.find((m) => m.machineId === rail.machineId) : undefined
  const fix = refreshing ? undefined : staleFix(entry)
  const signIn = fix && away && account
    ? { testId: 'usage-card-sign-in', label: `Sign in on ${away.name}`, onClick: () => signInOn(account, { machineId: away.machineId, name: away.name }) }
    : fix ? resolveAction(fix, {}, 'usage-card-sign-in') : null
  const ago = updatedAgo(entry.updated_at, now)
  const stale = limitsStale(entry, now)
  const freshness = refreshing ? 'Updating…' : ago ? (away ? `${ago} · ${away.name}` : ago) : null
  const small = muted(t, 1)
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <ProviderMark kind={kind} size={14} />
        <Label color={t.text} size={14} weight={600} truncate style={{ flexShrink: 1, minWidth: 0 }}>
          {name}
        </Label>
        {freshness && (
          // A live dot: green while the values are current, amber once they may be out of date.
          <div testId="usage-card-freshness" aria-label={refreshing ? freshness : stale ? `Last updated ${freshness}` : `Updated ${freshness}`} style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 1, minWidth: 0 }}>
            <div style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: refreshing ? ink(t, 0.45) : stale ? t.warning : t.green }} />
            <Label color={small} size={12} truncate>{freshness}</Label>
          </div>
        )}
        <div style={{ flexGrow: 1 }} />
        <div testId="usage-card-details" role="button" aria-label="Usage details" onClick={() => { setNav({ usageTab: 'limits' }); goPage('usage') }} style={{ ...cardRow, display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0, ...pressRow(t, t.buttonSecondaryHover) }}>
          <Label color={small} size={12}>Details</Label>
          <Icon source={N.chevronRight} size={12} color={small} />
        </div>
      </div>
      <CardAccounts kind={kind} />
      {entry.limits.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {entry.limits.map((limit) => <LimitRow key={`${limit.window_minutes ?? ''}-${limit.name}`} limit={limit} now={now} />)}
        </div>
      )}
      {reason && <Label color={small} size={12} lineHeight={17}>{reason}</Label>}
      {signIn && (
        <div testId={signIn.testId} onClick={signIn.onClick} style={{ ...cardRow, alignSelf: 'flex-start', ...pressRow(t, t.buttonSecondaryHover) }}>
          <Label color={t.text} size={13} weight={500}>{signIn.label}</Label>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingTop: 10, marginTop: -2, borderTopWidth: 1, borderColor: ink(t, 0.07) }}>
        <div testId="usage-card-accounts" onClick={() => openSettingsTab('accounts')} style={{ ...cardRow, ...pressRow(t, t.buttonSecondaryHover) }}>
          <Label color={small} size={13}>Manage accounts…</Label>
        </div>
        <div testId="usage-card-add" onClick={() => showDialog({ kind: 'account', provider: kind })} style={{ ...cardRow, display: 'flex', alignItems: 'center', gap: 4, ...pressRow(t, t.buttonSecondaryHover) }}>
          <Icon source={N.plus} size={12} color={small} />
          <Label color={small} size={13}>Add account</Label>
        </div>
      </div>
    </>
  )
}

/** One limit on one left edge: its name and refill time, then what is left beside a segmented meter, and the pace only when there is one. */
function LimitRow({ limit, now }: { limit: Limit; now: number }) {
  const t = useTheme()
  const fillMode = useLimitFillMode()
  const used = limitUsed(limit, now)
  const fill = limitFillPercent(used, fillMode)
  const pace = used === null ? null : limitPace(limit, now)
  const refill = refillsAt(limit, now)
  const tone = limitTone(used)
  const small = muted(t, 1)
  const label = limitLabel(limit)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <Label color={small} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{label}</Label>
        {refill && (
          // The agent's own wording, when Koko could not read it as a time, may be long: it gives way to the name.
          <div aria-label={resetLabel(limit, now) ?? refill} style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: limit.resets_at == null ? 1 : 0, minWidth: 0 }}>
            <Icon source={N.clock} size={12} color={small} />
            <Label color={small} size={12} lineHeight={16} truncate style={TABULAR}>{refill}</Label>
          </div>
        )}
      </div>
      {used === null ? (
        <Label color={small} size={13} lineHeight={22}>{limitUsageLabel(limit, now)}</Label>
      ) : (
        // The figure keeps one width so every meter in the card starts at the same x.
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, width: 76, flexShrink: 0 }}>
            <Label color={tone === 'normal' ? t.text : toneColor(t, tone)} size={17} lineHeight={22} weight={600} style={TABULAR}>{`${Math.round(100 - used)}%`}</Label>
            <Label color={small} size={12} lineHeight={22}>left</Label>
          </div>
          {fill !== null && (
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
              <Segments fill={fill} color={tone === 'normal' ? ink(t, 0.7) : toneColor(t, tone)} pace={pace ? limitPaceTickPercent(pace.evenLeft, fillMode) : null} label={label} valueText={limitUsageScreenReaderText(limit, now)} />
            </div>
          )}
        </div>
      )}
      {/* A spent limit already reads "0% left" in red; "Limit reached" would only repeat it. */}
      {pace && used !== null && used < 100 && <Label color={pace.short ? t.warning : small} size={12} lineHeight={16}>{pace.label}</Label>}
    </div>
  )
}

/** The meter: `SEGMENTS` cells lit by the reader's fill direction, and a tick where even spending would leave it. */
function Segments({ fill, color, pace, label, valueText }: { fill: number; color: string; pace: number | null; label: string; valueText: string }) {
  const t = useTheme()
  // Any spend lights a cell; only a full bar lights them all.
  const lit = fill <= 0 ? 0 : fill >= 100 ? SEGMENTS : Math.min(SEGMENTS - 1, Math.max(1, Math.round((fill / 100) * SEGMENTS)))
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fill)} aria-valuetext={valueText} style={{ position: 'relative', display: 'flex', gap: 2, height: 6 }}>
      {Array.from({ length: SEGMENTS }, (_, i) => (
        <div key={i} style={{ flexGrow: 1, flexBasis: 0, height: 6, borderRadius: 1.5, backgroundColor: i < lit ? color : ink(t, 0.1) }} />
      ))}
      {pace !== null && <div style={{ position: 'absolute', left: 0, top: -3, height: 12, width: `${pace}%`, borderRightWidth: 1.5, borderColor: ink(t, 0.55), pointerEvents: 'none' }} />}
    </div>
  )
}

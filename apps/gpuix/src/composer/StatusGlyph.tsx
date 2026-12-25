// `ComposerStatusGlyph.tsx`: one 16px glyph in the composer tray. The ring is the context window, the centre dot is
// the prompt cache, and the arc takes a warning tone when context is high or the account is nearly out of limit.
// Hovering it (250 ms in, 100 ms out) or pressing it opens the popover: prompt cache, context window, the account's
// limits and a note, in the desktop's `provider-usage-*` layout (`koko.css:720-795`) at its 14px base type.
import { useEffect, useState } from 'react'
import { contextUsage, bindingLimit, limitLabel, limitPace, limitTone, limitUsageLabel, limitUsed, resetLabel } from '@/lib/providerUsage'
import { accountsOfKind, cacheState, cacheDotOpacity, cacheValue, glyphAriaLabel, glyphTone, type CacheState } from '@/lib/accountUi'
import { CLI_ACCOUNT_NAME, CLI_INSTANCE, isCliInstance } from '@/lib/accounts'
import { getAppTypographyScale } from '@/lib/kit/appTypography'
import { idleCompactionAt, idleCompactionFor, promptCacheCaption, promptCacheRemainingMinutes, promptCacheWindow, type PromptCacheWindow } from '@/lib/promptCache'
import { clockTime } from '@/lib/format'
import { turnBreakdown } from './turnBreakdown.ts'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { PROVIDER_DISPLAY_NAME, type ProviderInstance, type ProviderUsage, type Usage } from '../../../../packages/koko-client/src/types.ts'
import { HoverScopeProvider, useHover } from '../kit/hover.tsx'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { useApp, usePaneAccess, type StateThread } from '../state.ts'
import { useNav } from '../nav/store.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { AccountMarkStack, LimitMeter } from '../usage/AccountMark.tsx'
import { loadAccountLimits, useAccountLimitEntries, useAccounts } from '../usage/accounts.ts'
import { useComposer } from './store.ts'
import { popoverStyle, PopupLayer, PopupPresence } from './Menu.tsx'
import type { Theme } from '../theme.ts'
import { ringValue } from '../motion/success.ts'
import { refreshContext, useRefreshPoint, useRotationPending } from '../coordinator/rotation.ts'
import { formatTokens, ROTATION_COPY } from '../../../../packages/koko-client/src/rotation.ts'
import { autoCompactMark } from '../../../../packages/koko-client/src/compaction.ts'
import { Button } from '../kit/Button.tsx'

type Limits = NonNullable<ProviderUsage['limits']>

const WIDTH = 368
const RADIUS = 18
const PAD = 16
/** `--app-font-size-ui` and `-ui-sm` (`provider-usage-content` and `-caption`), from the desktop's typography scale. */
const TYPE = getAppTypographyScale()
const UI = TYPE.uiPx
const SM = TYPE.uiSmPx
/** The trigger is 28px with the popup's right edge on its right edge: its centre is 14px in. */
const ORIGIN: [number, number] = [(WIDTH - 14) / WIDTH, 1]

/** The ring is context usage; the centre dot is the provider's cache window. */
export function StatusGlyph({ provider, running, draft = false }: { provider: ProviderInstance; running?: boolean; draft?: boolean }) {
  const t = useTheme()
  const pane = usePaneAccess()
  const usage = useApp(s => draft ? undefined : s.open.providerUsage)
  const last = useApp(s => {
    if (draft) return undefined
    for (let i = s.open.blocks.length - 1; i >= 0; i--) if (s.open.blocks[i]?.kind === 'turn_end') return s.open.blocks[i]
    return undefined
  })
  const activity = last?.at
  const turn = last?.kind === 'turn_end' ? last.usage : null
  const turnPartial = last?.kind === 'turn_end' && !!last.partial
  const settings = useComposer(s => s.settings)
  const env = settings?.providers[provider.kind]?.env
  const kind = provider.kind
  const instance = provider.instance ?? CLI_INSTANCE
  const accounts = useAccounts(kind)
  const own = accountsOfKind(accounts, kind)
  const multi = own.length > 1
  const account = own.find(entry => entry.provider.instance === instance)
  const accountName = isCliInstance(instance) ? CLI_ACCOUNT_NAME : account?.name ?? 'Account'
  const entries = useAccountLimitEntries()
  const global = useNav(s => s.limits.find(l => l.provider === kind))
  // The default account's limits are the daemon's global entry, polled anyway. Any other account is read only while the popover is open.
  const [preview, setPreview] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const { height, width: windowWidth } = useNativeWindowSize()
  const { ctl, state } = useHover<true>({ delay: 250, closeDelay: 100, hoverable: true })
  const open = state.active !== null
  useEffect(() => {
    if (!open) { setPreview(null); setPicking(false); return }
    if (multi) loadAccountLimits(accounts.map(a => a.provider))
  }, [open, kind, instance, multi, accounts])
  const entry = entries.find(item => item.provider === kind && item.instance === instance) ?? (!multi || account?.is_default ? global : undefined)
  const limits: Limits | undefined = entry?.limits.length ? entry.limits : multi ? undefined : usage?.limits

  // The cache the daemon recorded for the latest turn; threads from an older daemon estimate from the turn's end.
  const window = draft ? null : promptCacheWindow(kind, usage?.prompt_cache, activity, env)
  const [now, setNow] = useState(Date.now)
  const remaining = window ? promptCacheRemainingMinutes(window, now) : 0
  // One 15 s clock, only while a warm cache has a minute count to keep right, and only while the window is visible.
  useEffect(() => {
    if (!remaining || running || pane.frozen) return
    let timer: ReturnType<typeof setInterval> | undefined
    const sync = () => {
      if (isWindowVisible() && !timer) { setNow(Date.now()); timer = setInterval(() => setNow(Date.now()), 15_000) }
      else if (!isWindowVisible() && timer) { clearInterval(timer); timer = undefined }
    }
    const stop = onWindowVisibility(sync)
    sync()
    return () => { stop(); if (timer) clearInterval(timer) }
  }, [remaining > 0, running, window?.expiresAt, pane.frozen])
  const cache: CacheState | null = window ? cacheState(!!running, remaining) : null
  // The daemon leaves Coordinators (they refresh their context), subagents, inbound and moved threads alone.
  const compactable = useApp(s => { const thread = s.open.thread; return !thread?.coordinator_project_id && !thread?.subagent && !thread?.inbound && !thread?.moved })
  const compactAtMs = window && !running && compactable ? idleCompactionAt(window, idleCompactionFor(settings, { kind, instance }), kind, usage?.context?.used_tokens ?? null, now) : null
  const compactAt = compactAtMs === null ? null : clockTime(new Date(compactAtMs).toISOString())
  const context = contextUsage(usage?.context)
  const meter = useApp(s => draft ? undefined : s.open.contextMeter)
  const autoMark = autoCompactMark(settings?.compaction?.auto_compact_tokens?.[kind], context?.window)
  // A project Coordinator refreshes its context at a budget: a tick on the ring and a row in the popover (spec §10.1).
  const thread = useApp(s => draft ? null : s.open.thread)
  const refreshAt = useRefreshPoint(thread, context?.window)
  const rotating = useRotationPending(!!thread?.coordinator_project_id)
  const tick = context && refreshAt && refreshAt < context.window ? refreshAt / context.window : null
  const binding = limits ? bindingLimit(limits, now) : null
  const leftPercent = binding ? 100 - binding.used : null
  const tone = glyphTone(context?.percent ?? null, leftPercent)
  const [hovered, setHovered] = useState(false)
  const viewed = open && preview ? own.find(a => a.provider.instance === preview) : undefined
  const limitsFor = (a: typeof account) => a && a.provider.instance !== instance
    ? (entries.find(e => e.provider === kind && e.instance === a.provider.instance) ?? (a.is_default ? global : undefined))?.limits
    : limits
  const viewedName = viewed ? isCliInstance(viewed.provider.instance) ? CLI_ACCOUNT_NAME : viewed.name : accountName
  const label = glyphAriaLabel({
    contextPercent: context?.percent ?? null,
    cache,
    account: binding && leftPercent !== null ? { name: multi ? accountName : 'Account', leftPercent, windowLabel: limitLabel(binding.limit) } : null,
  })
  // `text-muted-foreground hover:text-foreground data-popup-open:text-foreground`; only the arc takes the tone.
  const base = hovered || open ? t.text : ink(t, t.variant === 'dark' ? 0.58 : 0.598)
  const arc = tone === 'critical' ? t.v('--destructive') : tone === 'warning' ? t.warning : t.link
  const head = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">'
  // The budget tick: a short radial stroke across the ring at the share of the window where the refresh happens.
  const budgetTick = tick ? `<path d="M12 .8v3.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" transform="rotate(${Math.round(tick * 3600) / 10} 12 12)"/>` : ''
  // Auto-compact mark: a short warning tick, distinct from the Coordinator refresh tick above.
  const autoTick = autoMark ? `<path d="M12 1.6v1.8" stroke="${t.warning}" stroke-width="2" stroke-linecap="round" transform="rotate(${Math.round(autoMark.fraction * 3600) / 10} 12 12)"/>` : ''
  const backdrop = `${head}<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2.5" opacity=".2"/>${cache && cache.state !== 'cold' ? `<circle cx="12" cy="12" r="2.5" fill="currentColor" opacity="${cacheDotOpacity(cache)}"/>` : ''}${budgetTick}${autoTick}</svg>`
  // Context used: eases from the old share to the new one after each turn (native ring, N2); it mounts at its value.
  const ring = context ? ringValue({ size: 24, radius: 9, strokeWidth: 2.5, fraction: context.percent / 100 }) : null
  const trigger = (
    <div
      testId="composer-status"
      role="button"
      tabIndex={0}
      aria-label={label}
      onMouseEnter={() => { setHovered(true); ctl.enter(true) }}
      onMouseLeave={() => { setHovered(false); ctl.leave(true) }}
      // A press opens at once; a popover already open from hover stays open (Base UI `stickIfOpen`).
      onClick={() => { if (ctl.active === null) ctl.openNow(true) }}
      onKeyDown={event => {
        if (event.key === 'enter' || event.key === 'space') ctl.openNow(true)
        // Hiding the popover claims the press (#735); with none open, Escape travels on.
        else if (event.key === 'escape' && open) { event.preventDefault(); ctl.hide() }
      }}
      onBlur={() => { if (!multi && !refreshAt) ctl.hide() }}
      style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, flexShrink: 0, borderRadius: 14, cursor: 'pointer', backgroundColor: open ? t.hover : undefined, hover: { backgroundColor: t.hover } }}
    >
      <svg source={backdrop} style={{ position: 'absolute', left: 6, top: 6, width: 16, height: 16, color: base, pointerEvents: 'none' }} />
      {ring && <svg source={ring.source} {...(ring.paintAnimation ? { paintAnimation: ring.paintAnimation } : {})} style={{ position: 'absolute', left: 6, top: 6, width: 16, height: 16, color: arc, pointerEvents: 'none' }} />}
    </div>
  )
  return (
    <div style={{ display: 'flex', position: 'relative', flexShrink: 0 }}>
      {trigger}
      <PopupPresence>{open && (
        <PopupLayer
          testId="composer-status-popover"
          side="top"
          align="end"
          sideOffset={10}
          still={state.instant}
          materialize={state.instant ? undefined : { origin: ORIGIN }}
          onMouseDownOutside={() => ctl.hide()}
          onKeyDown={event => { if (event.key === 'escape') { event.preventDefault(); ctl.hide() } }}
          onMouseEnter={() => ctl.popupEnter()}
          // The shorter account list can move the popup out from under the pointer.
          onMouseLeave={() => { if (!(picking && multi)) ctl.popupLeave() }}
          style={{ ...popoverStyle(t), borderRadius: RADIUS, boxShadow: shadowXl(t), width: Math.min(WIDTH, windowWidth - 32), maxHeight: Math.max(156, height - 128), overflowY: 'scroll', padding: PAD, display: 'flex', flexDirection: 'column' }}
        >
          <HoverScopeProvider ctl={ctl as never}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingBottom: 12, marginBottom: 12, borderBottomWidth: 1, borderColor: t.borderLight }}>
              <AccountMarkStack kind={kind} color={account?.color ?? null} size={18} />
              <Label size={14} color={t.text} weight={600} truncate style={{ flexGrow: 1 }}>{PROVIDER_DISPLAY_NAME[kind]}</Label>
              {multi && <Button testId="usage-account-picker" size="sm" variant="ghost" chevron onClick={() => setPicking(!picking)}>{viewed ? 'Preview · ' + viewedName : accountName}</Button>}
            </div>
            {picking && multi ? <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {own.map(a => {
                const name = isCliInstance(a.provider.instance) ? CLI_ACCOUNT_NAME : a.name
                const windows = limitsFor(a)
                const select = () => { setPreview(a.provider.instance === instance ? null : a.provider.instance); setPicking(false) }
                return <div key={a.provider.instance} role="button" tabIndex={0} aria-label={'Preview limits for ' + name} testId={'usage-preview-' + a.provider.instance}
                  onClick={select} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') select() }}
                  style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 8, borderRadius: 8, hover: { backgroundColor: t.hover }, cursor: 'pointer' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <AccountMarkStack kind={kind} color={a.color ?? null} size={12} />
                    <Label size={13} color={t.text} truncate>{name}</Label>
                    {a.provider.instance === instance && <Label size={12} color={t.link}>Active</Label>}
                  </div>
                  {windows?.length ? windows.map((w, i) => <Label key={i} size={12} color={t.textSecondary}>{limitLabel(w) + ' · ' + limitUsageLabel(w, now)}</Label>) : <Label size={12} color={t.textSecondary}>Limits unavailable</Label>}
                </div>
              })}
              <Label size={12} color={t.textSecondary}>Preview limits here. Switch accounts in the model picker.</Label>
            </div> : <UsagePopover draft={draft} turn={turn} turnPartial={turnPartial} usage={usage} kind={kind} window={window} compactAt={compactAt} cache={cache} remaining={remaining} limits={limitsFor(viewed)} accountName={multi ? viewedName : null} accountColor={(viewed ?? account)?.color ?? null} meter={meter} autoMark={autoMark} refresh={thread && refreshAt !== null ? { point: refreshAt, tick, disabled: !!running || rotating, onRefresh: () => void refreshContext(thread.id, (thread as StateThread).machineId) } : undefined} />}
          </HoverScopeProvider>
        </PopupLayer>
      )}</PopupPresence>
    </div>
  )
}

/** Tailwind `shadow-xl` (its larger layer), `popover.tsx`'s `rounded-2xl shadow-xl`. */
function shadowXl(t: Theme) {
  return { offsetX: 0, offsetY: 20, blurRadius: 25, spreadRadius: -5, color: t.variant === 'dark' ? 'rgba(0, 0, 0, 0.30)' : 'rgba(0, 0, 0, 0.10)' }
}

/** Re-render every 60 s while the popover is open, so the "resets in" lines stay right. Nothing runs while it is closed. */
function useOpenClock(): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

function UsagePopover({
  draft,
  turn,
  turnPartial,
  usage,
  kind,
  window,
  compactAt,
  cache,
  remaining,
  limits,
  accountName,
  accountColor,
  refresh,
  meter,
  autoMark,
}: {
  draft: boolean
  turn?: Usage | null
  /** The last turn failed after reporting these figures, so they may be incomplete. */
  turnPartial?: boolean
  usage?: ProviderUsage
  kind: ProviderInstance['kind']
  window: PromptCacheWindow | null
  /** When Koko compacts this thread if it stays idle (a local time), or `null`. */
  compactAt: string | null
  cache: CacheState | null
  remaining: number
  limits?: Limits
  accountName: string | null
  accountColor: string | null
  /** A project Coordinator: where it refreshes (0 is off), as a share of the window, and the manual refresh. */
  refresh?: { point: number; tick: number | null; disabled: boolean; onRefresh: () => void }
  meter?: 'unknown' | 'cleared'
  autoMark?: { tokens: number; fraction: number; label: string } | null
}) {
  const t = useTheme()
  const now = useOpenClock()
  const context = usage ? contextUsage(usage.context) : null
  const tokens = turn ? turnBreakdown(kind, turn) : null
  const ctxTone = context && context.percent >= 95 ? 'critical' : context && context.percent >= 80 ? 'warning' : 'normal'
  const detail = !window || !cache ? null : promptCacheCaption(window, cache.state, remaining, cache.state === 'warm' ? compactAt : null)
  const muted = ink(t, t.variant === 'dark' ? 0.58 : 0.598)
  return (
    <div testId="composer-status-content" style={{ display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0 }}>
      {!draft && <div style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          {context && <ContextDial percent={context.percent} tone={ctxTone} />}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            <Label color={muted} size={SM}>Context window</Label>
            {context ? <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
              <Label size={24} color={t.text} weight={600}>{formatTokens(context.used)}</Label>
              <Label size={14} color={muted}>{'/ ' + formatTokens(context.window)}</Label>
            </div> : <Caption color={muted}>{meter === 'unknown' ? 'Unknown after compaction. It updates on the next reply.' : meter === 'cleared' ? 'Cleared. It updates on the next reply.' : 'Context usage hasn’t been reported yet.'}</Caption>}
            {context && autoMark && <Caption color={muted} style={{ fontSize: 12, lineHeight: 16 }}>{autoMark.label}</Caption>}
            {cache && detail && <Caption color={muted} style={{ fontSize: 12, lineHeight: 16 }}>{'Cache ' + cacheValue(cache).toLowerCase() + ' · ' + detail}</Caption>}
          </div>
        </div>
        {context && (refresh?.tick != null || autoMark) && <div style={{ marginTop: 10 }}>
          <UsageMeter percent={context.percent} tone={ctxTone} label="Context used" tick={refresh?.tick ?? undefined} autoTick={autoMark?.fraction} />
        </div>}
        {refresh && (
          <div testId="composer-status-refresh" style={{ display: 'flex', flexDirection: 'column', marginTop: 12, paddingTop: 12, borderTopWidth: 1, borderColor: ink(t, 0.06) }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flexGrow: 1 }}>
                <Label color={t.text} size={SM} lineHeight={SM * 1.5}>{refresh.point > 0 ? `${ROTATION_COPY.refreshAt} ${formatTokens(refresh.point)}` : ROTATION_COPY.refreshOff}</Label>
                <Caption color={muted} style={{ fontSize: 12, lineHeight: 16 }}>{ROTATION_COPY.refreshMeta}</Caption>
              </div>
              <Button variant="ghost" size="sm" testId="composer-status-refresh-now" disabled={refresh.disabled} onClick={refresh.onRefresh}>{ROTATION_COPY.refreshNow}</Button>
            </div>
          </div>
        )}
      </div>}
      <div style={{ display: 'flex', flexDirection: 'column', marginTop: draft ? 0 : 12 }}>
        <div testId="composer-status-limits-label" style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10, minWidth: 0 }}>
          {accountName ? <>
            <Label color={muted} size={UI} lineHeight={UI * 1.5} style={{ flexShrink: 0 }}>Account limits</Label>
            <AccountMarkStack kind={kind} color={accountColor} size={12} />
            <Label color={t.text} size={UI} lineHeight={UI * 1.5} truncate>{accountName}</Label>
          </> : <Label color={muted} size={UI} lineHeight={UI * 1.5}>Account limits</Label>}
        </div>
        {/* Likewise the label's 10px and the caption's 8px collapse to 10px when no limit is reported. */}
        {limits?.length ? limits.map((limit, index) => {
          const used = limitUsed(limit, now)
          const name = limitLabel(limit)
          const pace = limitPace(limit, now)
          const reset = resetLabel(limit, now)
          return (
            <div key={`${limit.name}-${index}`} testId="composer-status-limit" data-tone={limitTone(used)} style={{ display: 'flex', flexDirection: 'column', marginTop: index === 0 ? 0 : 16 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', columnGap: 12, rowGap: 4, marginBottom: 8, minWidth: 0 }}>
                <Label color={t.text} size={UI} lineHeight={UI * 1.5} weight={500} style={{ minWidth: 0, flexShrink: 1 }}>{name}</Label>
                <Label color={muted} size={UI} lineHeight={UI * 1.5} weight={500}>{limitUsageLabel(limit, now)}</Label>
              </div>
              {used !== null && <LimitMeter left={100 - used} pace={pace} label={name} />}
              {/* No reset time, no line: `pace` needs one too. */}
              {reset !== null && <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginTop: used === null ? 0 : 8 }}>
                <Label color={muted} size={SM} lineHeight={SM * 1.5} truncate>{reset}</Label>
                {pace && <Label color={pace.short ? t.warning : muted} size={SM} lineHeight={SM * 1.5} style={{ flexShrink: 0 }}>{pace.label}</Label>}
              </div>}
            </div>
          )
        }) : <Caption color={muted}>Account limits haven’t been reported yet.</Caption>}
      </div>
      {tokens && (tokens.input > 0 || tokens.output > 0) && <div testId="composer-last-turn" style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 12, marginTop: 12, borderTopWidth: 1, borderColor: t.borderLight }}>
        <Heading label="Last turn" muted={muted}><Label color={muted} size={12}>{turnPartial ? 'Tokens, partial' : 'Tokens'}</Label></Heading>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          {([['Input', tokens.input], ['Output', tokens.output]] as const).map(([label, value]) =>
            <div key={label} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1 }}>
              <Label size={12} color={muted}>{label}</Label>
              <Label size={18} color={t.text} weight={500}>{value.toLocaleString()}</Label>
            </div>)}
        </div>
        {tokens.hit !== null && <>
          <div style={{ display: 'flex', height: 5, borderRadius: 3, overflow: 'hidden' }}>
            {([['Read', tokens.read, t.green], ['Write', tokens.write, t.link], ['Fresh', tokens.fresh, t.textTertiary]] as const).map(([key, n, color]) =>
              n > 0 && <div key={key} style={{ flexGrow: n, flexBasis: 0, backgroundColor: color }} />)}
          </div>
          <Caption color={muted}>{'Read ' + formatTokens(tokens.read) + ' · Write ' + formatTokens(tokens.write) + ' · Fresh ' + formatTokens(tokens.fresh)}</Caption>
          <Label color={t.green} size={13} weight={500}>{tokens.hit + '% cache hit · ' + tokens.read.toLocaleString() + ' input tokens reused'}</Label>
        </>}
      </div>}
      {!draft && <Caption color={muted} style={{ marginTop: 12 }}>Context can decrease after compaction.</Caption>}
    </div>
  )
}

/** `provider-usage-heading`: muted title on the left, the value on the right, 16px apart. */
function Heading({ label, muted, children, style }: { label: string; muted: string; children: React.ReactNode; style?: Record<string, unknown> }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, ...style }}>
      <Label color={muted} size={UI} lineHeight={UI * 1.5} weight={500}>{label}</Label>
      <div style={{ display: 'flex', flexShrink: 0 }}>{children}</div>
    </div>
  )
}

// Segments run clockwise from noon. Keep the track in one SVG for cheap repaints.
function ContextDial({ percent, tone }: { percent: number; tone: 'normal' | 'warning' | 'critical' }) {
  const t = useTheme()
  const color = tone === 'critical' ? t.red : tone === 'warning' ? t.warning : t.link
  const lit = Math.round(percent * 0.6)
  const ticks = Array.from({ length: 60 }, (_, i) =>
    '<path d="M50 1v10" opacity="' + (i < lit ? 1 : 0.2) + '" transform="rotate(' + i * 6 + ' 50 50)"/>').join('')
  return <div role="meter" aria-label="Context used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}
    style={{ position: 'relative', width: 94, height: 94, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
    <svg source={'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" stroke="currentColor" stroke-width="2.4">' + ticks + '</svg>'}
      style={{ width: 94, height: 94, position: 'absolute', top: 0, left: 0, color }} />
    <Label size={20} weight={600} color={t.text}>{Math.round(percent) + '%'}</Label>
  </div>
}

/** `provider-usage-caption`: 13px, muted, wraps anywhere. */
function Caption({ children, color, style }: { children: string; color: string; style?: Record<string, unknown> }) {
  return <text style={{ color, fontSize: SM, lineHeight: SM * 1.5, minWidth: 0, userSelect: 'none', ...style }}>{children}</text>
}

/** `provider-usage-meter`: a 4px pill, ink 10% track, ink 65% fill (warning or destructive near the limit). */
function UsageMeter({ percent, tone, label, tick, autoTick }: { percent: number; tone: 'normal' | 'warning' | 'critical'; label: string; /** Where a Coordinator refreshes, as a share of the window (0-1): a 2 × 12 px mark across the track. */ tick?: number; /** Where auto-compaction starts, as a share of the window (0-1): a shorter warning mark. */ autoTick?: number }) {
  const t = useTheme()
  const fill = tone === 'critical' ? t.v('--destructive') : tone === 'warning' ? t.warning : ink(t, 0.65)
  const meter = (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} style={{ display: 'flex', height: 4, borderRadius: 2, overflow: 'hidden', backgroundColor: ink(t, 0.1) }}>
      <div style={{ width: `${Math.max(0, Math.min(100, percent))}%`, height: 4, borderRadius: 2, backgroundColor: fill }} />
    </div>
  )
  if (tick === undefined && autoTick === undefined) return meter
  const mark = (share: number, testId: string, height: number, top: number, color: string) => (
    <div style={{ position: 'absolute', top, left: 0, right: 0, display: 'flex', pointerEvents: 'none' }}>
      <div style={{ width: `${Math.max(0, Math.min(100, share * 100))}%`, flexShrink: 0 }} />
      <div testId={testId} style={{ marginLeft: -1, width: 2, height, borderRadius: 1, backgroundColor: color, flexShrink: 0 }} />
    </div>
  )
  return (
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column' }}>
      {meter}
      {tick !== undefined && mark(tick, 'composer-status-tick', 12, -4, t.text)}
      {autoTick !== undefined && mark(autoTick, 'composer-status-auto-tick', 8, -2, t.warning)}
    </div>
  )
}

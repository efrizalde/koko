// Tagged replies and delegated work share the space above the Pal composer.
import { useEffect, useMemo, useState } from 'react'
import type { Pal, Thread } from '../../../../packages/koko-client/src/types.ts'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { withAlpha } from '../kit/Switch.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { N } from '../nav/glyphs.ts'
import { openThread } from '../nav/history.ts'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'
import { frostBackdrop, frostFill, raisedFill, raisedRim, useGlass } from '../platform/glass.ts'
import { getClient, useApp } from '../state.ts'
import { useChildThreads } from '../transcript/store.ts'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { TaggedRows } from './TaggedRows.tsx'
import { usePalMachine, useTaggedThreads, workingIn } from './store.ts'
import { palStateColor } from './PalAvatar.tsx'

const MAX_ITEMS = 4

export function PalDeskStrip({ pal }: { pal: Pal }) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const connected = useApp((s) => s.status === 'open')
  const threads = useApp((s) => s.threads)
  const parentId = pal.canonical_thread_id ?? ''
  const fetchedChildren = useChildThreads(parentId, connected && !!getClient() && !!parentId)
  const [expanded, setExpanded] = useState(false)
  const [pillHover, setPillHover] = useState(false)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [pulseOn, setPulseOn] = useState(true)

  const active = useMemo(() => {
    if (!parentId) return []
    const byId = new Map<string, Thread>()
    for (const th of fetchedChildren) byId.set(th.id, th)
    for (const th of threads) {
      if (th.parent_thread_id === parentId && !byId.has(th.id)) byId.set(th.id, th)
    }
    return [...byId.values()].filter(
      (th) => (!!th.delegation || !th.subagent) && (th.status === 'running' || th.status === 'awaiting-approval'),
    )
  }, [fetchedChildren, threads, parentId])

  const machineId = usePalMachine(pal)
  const tagged = useTaggedThreads(pal.id, machineId)
  const count = active.length + tagged.size
  const hasActive = count > 0
  const singleTag = count === 1 && tagged.size === 1
  const showList = singleTag || expanded
  const pillOccludeRef = useWebOcclusionRef(999, hasActive && !singleTag)
  const listOccludeRef = useWebOcclusionRef(14, hasActive && showList)
  useEffect(() => {
    setExpanded(tagged.size > 0 && count > 1)
  }, [tagged.size, count])

  useEffect(() => {
    if (!hasActive || singleTag || REDUCED_MOTION) return
    const timer = setInterval(() => setPulseOn((on) => !on), 1400)
    return () => clearInterval(timer)
  }, [hasActive, singleTag])

  if (!hasActive) return null

  const approvalCount = active.filter((th) => th.status === 'awaiting-approval').length
  const pendingTags = Array.from(tagged.values()).filter(rows => rows.some(row => row.pending_request)).length
  const hasApproval = approvalCount + pendingTags > 0
  const accent = hasApproval ? palStateColor(t, 'waiting') : t.link
  const visible = active.slice(0, MAX_ITEMS)
  const extra = active.length - visible.length

  const summary = tagged.size
    ? workingIn(count) + (hasApproval ? ` · ${approvalCount + pendingTags} waiting for you` : '')
    : active.length === 1
    ? hasApproval
      ? '1 background task · needs approval'
      : '1 background task running'
    : hasApproval
      ? `${active.length} background tasks · ${approvalCount} needs approval`
      : `${active.length} background tasks running`

  const pillSolid = dark ? 'rgba(28, 28, 30, 0.88)' : 'rgba(255, 255, 255, 0.9)'
  const pillBg = frostFill(g, 'menus', pillSolid, 'frostMenu')
  const cardBg = raisedFill(g, dark ? 'rgba(26, 26, 29, 0.94)' : 'rgba(255, 255, 255, 0.96)')
  const borderColor = raisedRim(g, pillHover ? withAlpha(accent, dark ? 0.36 : 0.28) : ink(t, dark ? 0.12 : 0.1))
  const rowHoverBg = g.on ? withAlpha(t.link, dark ? 0.12 : 0.08) : ink(t, dark ? 0.07 : 0.045)

  return (
    <div
      testId="pal-desk-strip"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 6,
        width: '100%',
        marginBottom: 8,
      }}
    >
      {showList && (
        <div
          ref={listOccludeRef}
          testId="pal-desk-list"
          backdrop={frostBackdrop(g, 'menus', 14)}
          style={{
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            width: '100%',
            maxWidth: 420,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: raisedRim(g, ink(t, dark ? 0.12 : 0.1)),
            backgroundColor: cardBg,
            paddingTop: 6,
            paddingBottom: 6,
            paddingLeft: 6,
            paddingRight: 6,
            gap: 2,
            maxHeight: 210,
            overflowY: 'scroll',
            ...(g.on
              ? {}
              : {
                  boxShadow: [
                    { offsetX: 0, offsetY: 8, blurRadius: 24, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.42)' : 'rgba(0, 0, 0, 0.12)' },
                  ],
                }),
          }}
        >
          {g.on && <GlassEdge radius={14} color={g.highlight} />}
          <TaggedRows machineId={machineId} groups={tagged} compact />
          {visible.map((th) => {
            const waiting = th.status === 'awaiting-approval'
            const rowAccent = waiting ? palStateColor(t, 'waiting') : t.link
            const isHovered = hoveredId === th.id
            const title = th.title || 'Background task'
            return (
              <div
                key={th.id}
                testId={`pal-desk-item-${th.id}`}
                role="button"
                tabIndex={0}
                aria-label={`${title}, ${waiting ? 'Needs approval' : 'Running'}`}
                onMouseEnter={() => setHoveredId(th.id)}
                onMouseLeave={() => setHoveredId((id) => (id === th.id ? null : id))}
                onClick={() => openThread(th.id, (th as { machineId?: string }).machineId)}
                onKeyDown={(e) => {
                  if (e.key === 'enter' || e.key === 'space') openThread(th.id, (th as { machineId?: string }).machineId)
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  minHeight: 32,
                  paddingLeft: 8,
                  paddingRight: 10,
                  paddingTop: 5,
                  paddingBottom: 5,
                  borderRadius: 9,
                  backgroundColor: isHovered ? rowHoverBg : 'transparent',
                  cursor: 'pointer',
                  minWidth: 0,
                }}
              >
                <div style={{ display: 'flex', flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
                  <ProviderMark kind={th.provider.kind} size={14} />
                </div>
                <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
                  <Label color={t.text} size={12.5} lineHeight={16} weight={500} truncate>{title}</Label>
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 5,
                    flexShrink: 0,
                    paddingLeft: 7,
                    paddingRight: 7,
                    paddingTop: 2,
                    paddingBottom: 2,
                    borderRadius: 999,
                    backgroundColor: withAlpha(rowAccent, dark ? 0.16 : 0.12),
                  }}
                >
                  <div style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: rowAccent, flexShrink: 0 }} />
                  <Label color={rowAccent} size={11} lineHeight={14} weight={500}>
                    {waiting ? 'Needs approval' : 'Running'}
                  </Label>
                </div>
              </div>
            )
          })}
          {extra > 0 && (
            <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 2, paddingBottom: 2 }}>
              <Label color={t.textTertiary} size={11} lineHeight={14}>{`+${extra} more running`}</Label>
            </div>
          )}
        </div>
      )}

      {!singleTag && <div
        ref={pillOccludeRef}
        testId="pal-desk-pill"
        role="button"
        tabIndex={0}
        aria-label={`${summary}, ${expanded ? 'hide list' : 'view tasks'}`}
        aria-expanded={expanded}
        backdrop={frostBackdrop(g, 'menus', 999)}
        onMouseEnter={() => setPillHover(true)}
        onMouseLeave={() => setPillHover(false)}
        onClick={() => setExpanded((open) => !open)}
        onKeyDown={(e) => {
          if (e.key === 'enter' || e.key === 'space') setExpanded((open) => !open)
        }}
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          gap: 7,
          height: 28,
          paddingLeft: 10,
          paddingRight: 10,
          borderRadius: 999,
          borderWidth: 1,
          borderColor,
          backgroundColor: pillHover && g.on ? withAlpha(t.link, dark ? 0.14 : 0.08) : pillBg,
          cursor: 'pointer',
          overflow: 'hidden',
          ...(g.on
            ? {}
            : {
                boxShadow: [
                  { offsetX: 0, offsetY: 4, blurRadius: 14, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.34)' : 'rgba(0, 0, 0, 0.08)' },
                ],
              }),
        }}
      >
        {g.on && <GlassEdge radius={999} color={g.highlight} />}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 12,
            height: 12,
            borderRadius: 6,
            backgroundColor: withAlpha(accent, pulseOn ? 0.24 : 0.1),
            flexShrink: 0,
          }}
        >
          <div
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: accent,
              opacity: pulseOn ? 1 : 0.65,
              flexShrink: 0,
            }}
          />
        </div>
        <Label color={t.text} size={12} lineHeight={16} weight={500}>{summary}</Label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 3, paddingLeft: 2, flexShrink: 0 }}>
          <Label color={pillHover ? t.text : t.textSecondary} size={11.5} lineHeight={15} weight={500}>
            {expanded ? 'Hide' : 'View'}
          </Label>
          <Chevron open={expanded} source={N.chevronDown} turn={180} duration={0.2} size={11} color={pillHover ? t.text : t.textSecondary} />
        </div>
      </div>}
    </div>
  )
}

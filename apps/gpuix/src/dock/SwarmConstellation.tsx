import { useMemo, useRef } from 'react'
import {
  computeConstellationLayout,
  deriveSwarmEdges,
  type SwarmEdge,
} from '../../../../packages/koko-client/src/swarm.ts'
import type { SwarmMember, ThreadSwarmSnapshot } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { useControls } from '../kit/controls.ts'
import { popAnimation, useCountPop } from '../kit/Pop.tsx'
import { WorkingGlyph } from '../kit/Working.tsx'
import { ISLAND, NATIVE_PAINT_ANIMATIONS } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { N } from '../nav/glyphs.ts'
import { muted } from '../nav/overlay.tsx'
import { Shimmer } from '../transcript/motion.tsx'
import { ink, Label, modelLabel, REDUCED_MOTION, useTheme } from '../ui.tsx'

interface Point {
  x: number
  y: number
}

const PULSE_STEPS = [0.2, 0.4, 0.6, 0.8] as const

function fmt(n: number): string {
  return n.toFixed(1)
}

function edgeCurve(
  a: Point,
  b: Point,
  cx: number,
  cy: number,
  index: number,
  betweenWorkers = false,
): { d: string; ctrl: Point } {
  const mx = (a.x + b.x) / 2
  const my = (a.y + b.y) / 2
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len
  const ny = dx / len
  const sign = index % 2 === 0 ? 1 : -1
  if (betweenWorkers) {
    const outX = mx - cx
    const outY = my - cy
    const outLen = Math.hypot(outX, outY)
    const arc = Math.min(46, len * 0.28)
    const dirX = outLen > 12 ? outX / outLen : nx * sign
    const dirY = outLen > 12 ? outY / outLen : ny * sign
    const ctrl = { x: mx + dirX * arc, y: my + dirY * arc }
    return {
      d: `M${fmt(a.x)} ${fmt(a.y)} Q${fmt(ctrl.x)} ${fmt(ctrl.y)} ${fmt(b.x)} ${fmt(b.y)}`,
      ctrl,
    }
  }
  const toCenterX = cx - mx
  const toCenterY = cy - my
  const curveScale = Math.min(24, len * 0.16)
  // Bend gently outward or perpendicular to avoid overlapping straight spokes.
  const hasCenterBias = Math.hypot(toCenterX, toCenterY) > 12
  const bendX = hasCenterBias ? (-toCenterX / Math.hypot(toCenterX, toCenterY)) * curveScale * 0.55 : nx * curveScale * 0.65 * sign
  const bendY = hasCenterBias ? (-toCenterY / Math.hypot(toCenterX, toCenterY)) * curveScale * 0.55 : ny * curveScale * 0.65 * sign
  const ctrl = { x: mx + bendX, y: my + bendY }
  return {
    d: `M${fmt(a.x)} ${fmt(a.y)} Q${fmt(ctrl.x)} ${fmt(ctrl.y)} ${fmt(b.x)} ${fmt(b.y)}`,
    ctrl,
  }
}

function quadPoint(a: Point, ctrl: Point, b: Point, t: number): Point {
  const inv = 1 - t
  return {
    x: inv * inv * a.x + 2 * inv * t * ctrl.x + t * t * b.x,
    y: inv * inv * a.y + 2 * inv * t * ctrl.y + t * t * b.y,
  }
}

function wrapSvg(width: number, height: number, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Math.max(1, Math.round(width))} ${Math.max(1, Math.round(height))}" width="${Math.max(1, Math.round(width))}" height="${Math.max(1, Math.round(height))}">${body}</svg>`
}

function UnreadPill({ count, accent }: { count: number; accent: string }) {
  const t = useTheme()
  const popKey = useCountPop(count)
  const fg = t.variant === 'light' ? '#ffffff' : '#151515'
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minWidth: 16, height: 15, paddingLeft: 4, paddingRight: 4, borderRadius: 999, backgroundColor: accent, flexShrink: 0 }}>
      <Label key={popKey} size={9} weight={600} color={fg} paintAnimation={popAnimation()}>{String(count)}</Label>
    </div>
  )
}

function nodePillWidth(member: SwarmMember, maxWidth: number, compact: boolean): number {
  const sub = compact ? '' : member.activity || (member.model ? modelLabel(member.model) : member.role || '')
  const textWidth = Math.max(member.name.length * (compact ? 6.5 : 7.2), sub.length * 5.8)
  const chrome = (compact ? 34 : 36) + (member.unread ? 22 : 0)
  return Math.round(Math.min(maxWidth, Math.max(compact ? 60 : 92, textWidth + chrome)))
}

export function SwarmConstellation({
  swarm,
  width,
  height,
  compact = false,
  showKilled = false,
  selectedMember,
  onSelectMember,
  onOpenSide,
  testIdPrefix = 'swarm-constellation',
}: {
  swarm: ThreadSwarmSnapshot
  width: number
  height: number
  compact?: boolean
  showKilled?: boolean
  selectedMember: string | null
  onSelectMember: (name: string | null) => void
  onOpenSide?: (threadId: string) => void
  testIdPrefix?: string
}) {
  const t = useTheme()
  const c = useControls()
  const loop = useLoopRunning(!REDUCED_MOTION)
  const stageWidth = Math.max(220, Math.round(width))
  const lastNodeClickRef = useRef<{ name: string; at: number } | null>(null)
  const suppressBgClickAtRef = useRef(0)

  const pillW = compact ? 104 : 142
  const pillH = compact ? 30 : 40
  const padX = Math.ceil(pillW / 2) + (compact ? 10 : 18)
  const padY = Math.ceil(pillH / 2) + (compact ? 10 : 18)

  const layout = useMemo(
    () => computeConstellationLayout(swarm.members ?? [], stageWidth, height, { showKilled, padX, padY }),
    [swarm.members, stageWidth, height, showKilled, padX, padY],
  )

  const nodeMap = useMemo(() => new Map(layout.nodes.map((node) => [node.member.name, node])), [layout.nodes])
  const visibleNames = useMemo(() => new Set(layout.nodes.map((node) => node.member.name)), [layout.nodes])
  const edges = useMemo(() => deriveSwarmEdges(swarm, visibleNames), [swarm, visibleNames])

  const neighborSet = useMemo(() => {
    const neighbors = new Set<string>()
    if (!selectedMember) return neighbors
    neighbors.add(selectedMember)
    for (const edge of edges) {
      if (edge.from === selectedMember) neighbors.add(edge.to)
      if (edge.to === selectedMember) neighbors.add(edge.from)
    }
    return neighbors
  }, [edges, selectedMember])

  const geometry = useMemo(() => {
    const dimPaths: string[] = []
    const activePaths: string[] = []
    const pulseLayers: string[][] = PULSE_STEPS.map(() => [])
    const staticDots: string[] = []

    edges.forEach((edge: SwarmEdge, idx: number) => {
      const from = nodeMap.get(edge.from)
      const to = nodeMap.get(edge.to)
      if (!from || !to) return
      const curve = edgeCurve(from, to, layout.cx, layout.cy, idx, !from.isHub && !to.isHub)
      const touchesSelection = !!selectedMember && (edge.from === selectedMember || edge.to === selectedMember)
      const emphasized = touchesSelection || (!selectedMember && (edge.recent || edge.kind === 'handoff'))

      if (emphasized) {
        const strokeWidth = edge.kind === 'handoff' ? (compact ? 1.5 : 1.8) : 1.3
        activePaths.push(`<path d="${curve.d}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round"/>`)
      } else {
        const dash = edge.kind === 'hierarchy' ? '' : ' stroke-dasharray="3 3"'
        dimPaths.push(`<path d="${curve.d}" fill="none" stroke="currentColor" stroke-width="1.1"${dash}/>`)
      }

      if (edge.recent || touchesSelection) {
        const radius = compact ? 2.4 : 3.0
        PULSE_STEPS.forEach((step, stepIdx) => {
          const pt = quadPoint(from, curve.ctrl, to, step)
          pulseLayers[stepIdx]!.push(`<circle cx="${fmt(pt.x)}" cy="${fmt(pt.y)}" r="${radius}" fill="currentColor"/>`)
        })
        const mid = quadPoint(from, curve.ctrl, to, 0.5)
        staticDots.push(`<circle cx="${fmt(mid.x)}" cy="${fmt(mid.y)}" r="${radius}" fill="currentColor"/>`)
      }
    })

    const innerRx = Math.max(24, layout.rx * 0.54)
    const innerRy = Math.max(18, layout.ry * 0.54)
    const orbitals = [
      `<ellipse cx="${fmt(layout.cx)}" cy="${fmt(layout.cy)}" rx="${fmt(layout.rx)}" ry="${fmt(layout.ry)}" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="2 5"/>`,
      `<ellipse cx="${fmt(layout.cx)}" cy="${fmt(layout.cy)}" rx="${fmt(innerRx)}" ry="${fmt(innerRy)}" fill="none" stroke="currentColor" stroke-width="0.9"/>`,
    ].join('')

    const workingNodes = layout.nodes.filter((node) => node.member.status === 'working')
    const haloInner = workingNodes
      .map((node) => `<circle cx="${fmt(node.x)}" cy="${fmt(node.y)}" r="${compact ? 22 : 28}" fill="none" stroke="currentColor" stroke-width="1.2"/>`)
      .join('')
    const haloOuter = workingNodes
      .map((node) => `<circle cx="${fmt(node.x)}" cy="${fmt(node.y)}" r="${compact ? 30 : 38}" fill="none" stroke="currentColor" stroke-width="1"/>`)
      .join('')

    return {
      baseSvg: wrapSvg(stageWidth, height, `${orbitals}${dimPaths.join('')}`),
      activeSvg: activePaths.length ? wrapSvg(stageWidth, height, activePaths.join('')) : null,
      pulseSvgs: pulseLayers.map((dots) => (dots.length ? wrapSvg(stageWidth, height, dots.join('')) : null)),
      staticDotsSvg: staticDots.length ? wrapSvg(stageWidth, height, staticDots.join('')) : null,
      haloSvgs: [
        haloInner ? wrapSvg(stageWidth, height, haloInner) : null,
        haloOuter ? wrapSvg(stageWidth, height, haloOuter) : null,
      ],
    }
  }, [edges, nodeMap, layout, stageWidth, height, selectedMember, compact])

  const animate = NATIVE_PAINT_ANIMATIONS && loop.running
  const layerStyle = {
    position: 'absolute' as const,
    left: 0,
    top: 0,
    width: stageWidth,
    height,
    pointerEvents: 'none' as const,
  }
  const svgAnim = (cycleMs: number, delayMs: number) =>
    (animate ? { paintAnimation: { kind: 'matrix', cycleMs, delayMs } } : {}) as Record<string, unknown>

  return (
    <div
      ref={loop.ref}
      testId={testIdPrefix}
      onClick={() => {
        if (Date.now() - suppressBgClickAtRef.current < 120) return
        onSelectMember(null)
      }}
      style={{
        position: 'relative',
        width: stageWidth,
        height,
        borderRadius: 12,
        backgroundColor: t.surface,
        borderWidth: 1,
        borderColor: t.borderLight,
        overflow: 'hidden',
        flexShrink: 0,
      }}
    >
      <div {...ISLAND} style={layerStyle}>
        <svg source={geometry.baseSvg} style={{ ...layerStyle, color: ink(t, 0.14) }} />
        {geometry.activeSvg && (
          <svg source={geometry.activeSvg} style={{ ...layerStyle, color: c.accent, opacity: 0.45 }} />
        )}
        {animate
          ? geometry.pulseSvgs.map((src, idx) =>
              src ? (
                <svg
                  key={`pulse-${idx}`}
                  source={src}
                  {...svgAnim(1480, idx * 210)}
                  style={{ ...layerStyle, color: c.accent, opacity: 0.9 }}
                />
              ) : null,
            )
          : geometry.staticDotsSvg && (
              <svg source={geometry.staticDotsSvg} style={{ ...layerStyle, color: c.accent, opacity: 0.72 }} />
            )}
        {geometry.haloSvgs.map((src, idx) =>
          src ? (
            <svg
              key={`halo-${idx}`}
              source={src}
              {...svgAnim(1850, idx * 320)}
              style={{ ...layerStyle, color: c.accent, opacity: idx === 0 ? 0.5 : 0.28 }}
            />
          ) : null,
        )}
      </div>

      {layout.nodes.map((node) => (
        <ConstellationNodePill
          key={node.member.conversation_id || node.member.name}
          member={node.member}
          x={node.x}
          y={node.y}
          isHub={node.isHub}
          width={nodePillWidth(node.member, pillW, compact)}
          height={pillH}
          compact={compact}
          selected={selectedMember === node.member.name}
          dimmed={!!selectedMember && !neighborSet.has(node.member.name)}
          testId={`${testIdPrefix}-node-${node.member.name}`}
          onClick={() => {
            const now = Date.now()
            suppressBgClickAtRef.current = now
            const prev = lastNodeClickRef.current
            lastNodeClickRef.current = { name: node.member.name, at: now }
            if (prev && prev.name === node.member.name && now - prev.at < 320 && !node.isHub && node.member.thread_id && onOpenSide) {
              onOpenSide(node.member.thread_id)
              return
            }
            onSelectMember(selectedMember === node.member.name ? null : node.member.name)
          }}
        />
      ))}

      {layout.nodes.length === 0 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%' }}>
          <Label color={muted(t, 0.65)} size={12}>No active members in the constellation yet.</Label>
        </div>
      )}
    </div>
  )
}

function ConstellationNodePill({
  member,
  x,
  y,
  isHub,
  width,
  height,
  compact,
  selected,
  dimmed,
  testId,
  onClick,
}: {
  member: SwarmMember
  x: number
  y: number
  isHub: boolean
  width: number
  height: number
  compact: boolean
  selected: boolean
  dimmed: boolean
  testId: string
  onClick: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const working = member.status === 'working'
  const killed = member.status === 'killed'
  const failed = !!member.failure
  const bg = selected ? c.primary.bg : isHub ? t.buttonSecondary : t.surface
  const borderColor = failed ? t.red : selected ? c.accent : working ? c.accent : isHub ? t.border : t.borderLight
  const subText = member.activity || (member.model ? modelLabel(member.model) : member.role)

  const radius = compact ? 999 : 11
  const opaqueBase = t.variant === 'dark' ? '#1c1c1c' : '#f7f6f2'

  return (
    <div
      style={{
        position: 'absolute',
        left: Math.round(x - width / 2),
        top: Math.round(y - height / 2),
        width,
        height,
        borderRadius: radius,
        backgroundColor: opaqueBase,
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={`${member.name}, ${failed ? member.failure!.kind : member.status}`}
        testId={testId}
        onClick={onClick}
        onKeyDown={(e) => {
          if (e.key === 'enter' || e.key === 'space') onClick()
        }}
        style={{
          width,
          height,
          paddingLeft: compact ? 8 : 10,
          paddingRight: compact ? 7 : 9,
          borderRadius: radius,
          borderWidth: 1,
          borderColor,
          backgroundColor: bg,
          opacity: dimmed ? 0.56 : killed ? 0.65 : 1,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: compact ? 0 : 1,
          cursor: 'pointer',
          hover: { backgroundColor: selected ? c.primary.hover : ink(t, 0.08) },
        }}
      >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        {working ? (
          <WorkingGlyph size={compact ? 11 : 12} color={c.accent} />
        ) : (
          <Icon
            source={failed ? N.info : killed ? N.x : isHub ? N.users : N.clock}
            size={compact ? 11 : 12}
            color={failed ? t.red : selected ? c.accentFg : isHub ? t.text : muted(t, 0.72)}
          />
        )}
        <Label
          color={selected ? c.accentFg : t.text}
          size={compact ? 11 : 12}
          weight={600}
          truncate
          style={{ flexGrow: 1, minWidth: 0 }}
        >
          {member.name}
        </Label>
        {!!member.unread && <UnreadPill count={member.unread} accent={c.accent} />}
      </div>
      {!compact && subText && (
        working && member.activity ? (
          <Shimmer text={member.activity} color={muted(t, 0.76)} size={10} lineHeight={13} />
        ) : (
          <Label color={failed ? t.red : muted(t, 0.66)} size={10} lineHeight={13} truncate>
            {failed ? member.failure!.text : subText}
          </Label>
        )
      )}
    </div>
    </div>
  )
}

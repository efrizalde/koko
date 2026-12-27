// Step 1's signature centerpiece: the Gargantua Orbital Capture stage.
// Ready agents lock onto the luminous Inner Active Orbit with the Default agent crowned at 12 o'clock periapsis
// and stepped ASCII particle tethers streaming into the live Gargantua Core. Unconfigured agents drift on the
// outer dashed ring alongside a "+ Dock ACP agent" port; once ready, they accelerate inward into active orbit.
import { memo, useMemo, useRef, useState } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import type { ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { PaintTranslate } from '../drag/PaintTranslate.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { pressTransform } from '../motion/press.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { FONT_MONO } from '../theme.ts'
import { Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import type { Agent } from './agentsStore.ts'
import { useGargantuaTick } from './Gargantua.tsx'
import { tetherGlyphs } from './gargantuaEngine.ts'
import { STATE_WORD, type AgentState } from './model.ts'
import { STEP_FOOTER_H } from './StepFooter.tsx'

const STAGE_BAR_H = 52 // Matches STEP_BAR_H in Welcome.tsx

export interface StageRect {
  x: number
  y: number
  width: number
  height: number
  stacked: boolean
}

/** Shared fullscreen stage rectangle used by both AgentsScene and GargantuaBackdrop. */
export function computeAgentsStageRect(windowW: number, windowH: number): StageRect {
  return {
    x: 0,
    y: STAGE_BAR_H,
    width: windowW,
    height: Math.max(460, windowH - STAGE_BAR_H - STEP_FOOTER_H),
    stacked: false,
  }
}

/** Exact window-space center and inner orbit radii of Gargantua Core inside Step 1. */
export function computeAgentsCorePoint(windowW: number, windowH: number) {
  const rect = computeAgentsStageRect(windowW, windowH)
  const geo = computeOrbitalGeometry(rect.width, rect.height)
  return {
    x: rect.x + geo.cx,
    y: rect.y + geo.cy,
    innerRx: geo.innerRx,
    innerRy: geo.innerRy,
    rect,
  }
}

export interface OrbitalGeometry {
  width: number
  height: number
  cx: number
  cy: number
  innerRx: number
  innerRy: number
  outerRx: number
  outerRy: number
}

export function computeOrbitalGeometry(width: number, height: number): OrbitalGeometry {
  const usableW = Math.max(460, width)
  const usableH = Math.max(420, height)
  const cx = Math.round(usableW / 2)
  const cy = Math.round(usableH * 0.49)
  const innerRx = Math.min(248, Math.round(usableW * 0.21))
  const innerRy = Math.min(182, Math.round(usableH * 0.28))
  const outerRx = Math.min(410, Math.round(usableW * 0.34))
  const outerRy = Math.min(258, Math.round(usableH * 0.39))
  return { width: usableW, height: usableH, cx, cy, innerRx, innerRy, outerRx, outerRy }
}

export interface OrbitalPlacement {
  kind: ProviderKind
  ring: 'inner' | 'outer'
  x: number
  y: number
  isDefault: boolean
}

export interface AgentCardPosition {
  x: number
  y: number
  side: 'left' | 'right'
}

/** Place the compact anchored detail card directly beside a capsule without clipping or hitting the bottom strip. */
export function computeAgentCardPosition(
  placement: OrbitalPlacement,
  geo: OrbitalGeometry,
  cardW = 258,
  cardH = 152,
): AgentCardPosition {
  const capHalf = placement.isDefault ? 36 : placement.ring === 'inner' ? 33 : 30
  const gap = 12
  let side: 'left' | 'right'
  let x: number

  if (placement.x < geo.cx - 40) {
    side = 'left'
    x = Math.round(placement.x - capHalf - gap - cardW)
    if (x < 20) {
      side = 'right'
      x = Math.round(placement.x + capHalf + gap)
    }
  } else if (placement.x > geo.cx + 40) {
    side = 'right'
    x = Math.round(placement.x + capHalf + gap)
    if (x + cardW > geo.width - 20) {
      side = 'left'
      x = Math.round(placement.x - capHalf - gap - cardW)
    }
  } else {
    side = 'right'
    x = Math.round(placement.x + capHalf + gap)
  }

  x = Math.max(16, Math.min(Math.max(16, geo.width - cardW - 16), x))
  const yOffset = placement.isDefault ? 56 : 32
  const y = Math.max(20, Math.min(Math.max(20, geo.height - cardH - 64), Math.round(placement.y - yOffset)))
  return { x, y, side }
}

const OUTER_ANGLES = [
  (-148 * Math.PI) / 180, // 10 o'clock
  (-32 * Math.PI) / 180,  // 2 o'clock
  (172 * Math.PI) / 180,  // 9 o'clock
  (8 * Math.PI) / 180,    // 3 o'clock
  (138 * Math.PI) / 180,  // 7:30
  (42 * Math.PI) / 180,   // 4:30
  (-90 * Math.PI) / 180,  // fallback 12 o'clock if 0 ready
] as const

const INNER_SLOTS_BY_COUNT: Record<number, readonly number[]> = {
  1: [-Math.PI / 2],
  2: [-Math.PI / 2, Math.PI / 2],
  3: [-Math.PI / 2, (145 * Math.PI) / 180, (35 * Math.PI) / 180],
  4: [-Math.PI / 2, (152 * Math.PI) / 180, (28 * Math.PI) / 180, Math.PI / 2],
  5: [-Math.PI / 2, (-150 * Math.PI) / 180, (-30 * Math.PI) / 180, (140 * Math.PI) / 180, (40 * Math.PI) / 180],
  6: [-Math.PI / 2, (-148 * Math.PI) / 180, (-32 * Math.PI) / 180, (150 * Math.PI) / 180, (30 * Math.PI) / 180, Math.PI / 2],
  7: [-Math.PI / 2, (-142 * Math.PI) / 180, (-38 * Math.PI) / 180, (176 * Math.PI) / 180, (4 * Math.PI) / 180, (132 * Math.PI) / 180, (48 * Math.PI) / 180],
}

/**
 * Pure orbital placement: ready agents capture onto the Inner Active Ring with `defaultKind` crowned at 12 o'clock,
 * and every other agent drifts on the Outer Drift Ring.
 */
export function computeOrbitalPlacements(
  agents: readonly Pick<Agent, 'kind' | 'state'>[],
  defaultKind: ProviderKind | null,
  geo: OrbitalGeometry,
): OrbitalPlacement[] {
  const ready = agents.filter((a) => a.state === 'ready')
  const outer = agents.filter((a) => a.state !== 'ready')

  // Put defaultKind first so it always takes the 12 o'clock periapsis crown (-PI/2).
  const orderedReady = [
    ...ready.filter((a) => a.kind === defaultKind),
    ...ready.filter((a) => a.kind !== defaultKind),
  ]

  const placements: OrbitalPlacement[] = []
  const innerAngles = INNER_SLOTS_BY_COUNT[orderedReady.length] ?? INNER_SLOTS_BY_COUNT[7]!
  orderedReady.forEach((agent, index) => {
    const angle = innerAngles[index] ?? (-Math.PI / 2 + (index * Math.PI * 2) / Math.max(1, orderedReady.length))
    placements.push({
      kind: agent.kind,
      ring: 'inner',
      x: Math.round(geo.cx + Math.cos(angle) * geo.innerRx),
      y: Math.round(geo.cy + Math.sin(angle) * geo.innerRy),
      isDefault: agent.kind === defaultKind,
    })
  })

  outer.forEach((agent, index) => {
    const angle = OUTER_ANGLES[index] ?? ((index * Math.PI * 2) / Math.max(1, outer.length))
    placements.push({
      kind: agent.kind,
      ring: 'outer',
      x: Math.round(geo.cx + Math.cos(angle) * geo.outerRx),
      y: Math.round(geo.cy + Math.sin(angle) * geo.outerRy),
      isDefault: false,
    })
  })

  return placements
}

const orbitEllipseSvg = (w: number, h: number, cx: number, cy: number, rx: number, ry: number, dashed: boolean) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="none" stroke="#000" stroke-width="${dashed ? 1 : 1.2}"${dashed ? ' stroke-dasharray="4 6"' : ''}/></svg>`

const ORBIT_SPRING = { type: 'spring', duration: 0.56, bounce: 0.08 } as const

function stateTone(state: AgentState, isDefault: boolean, dark: boolean) {
  if (isDefault) return { ring: dark ? KOKO_COLORS.lime : '#526D28', word: dark ? KOKO_COLORS.lime : '#526D28', dot: dark ? KOKO_COLORS.lime : '#526D28' }
  if (state === 'ready') return { ring: dark ? '#40C977' : '#008A38', word: dark ? '#40C977' : '#008A38', dot: dark ? '#40C977' : '#008A38' }
  if (state === 'signin' || state === 'unknown' || state === 'models' || state === 'waiting' || state === 'installing') {
    return { ring: dark ? '#3B82F6' : '#0169CC', word: dark ? '#7EB4FF' : '#0169CC', dot: dark ? '#3B82F6' : '#0169CC' }
  }
  if (state === 'update') return { ring: dark ? '#FA423E' : '#BA2623', word: dark ? '#FF7B78' : '#BA2623', dot: dark ? '#FA423E' : '#BA2623' }
  return { ring: dark ? '#2F2F36' : '#CFCFC7', word: dark ? '#7A7A84' : '#777777', dot: dark ? '#55555E' : '#999999' }
}

const Capsule = memo(function Capsule({
  agent,
  placement,
  selected,
  accountCount,
  onSelect,
  onPromoteDefault,
}: {
  agent: Agent
  placement: OrbitalPlacement
  selected: boolean
  accountCount: number
  onSelect: () => void
  onPromoteDefault: () => void
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const [hover, setHover] = useState(false)
  const lastClickRef = useRef(0)
  const handleClick = () => {
    const now = performance.now()
    onSelect()
    if (now - lastClickRef.current < 360 && agent.state === 'ready' && !isDefault) {
      lastClickRef.current = 0
      onPromoteDefault()
      return
    }
    lastClickRef.current = now
  }
  const { isDefault, ring } = placement
  const size = isDefault ? 64 : ring === 'inner' ? 58 : 52
  const outerW = 132
  const boxX = Math.round((outerW - size) / 2)
  const capRadius = Math.round(size * 0.34)
  const tone = stateTone(agent.state, isDefault, dark)
  const checking = agent.state === 'checking'
  const missing = agent.state === 'missing' || agent.state === 'disabled'
  const cardBg = isDefault
    ? (dark ? '#202717' : '#ECF3DD')
    : ring === 'inner'
      ? (dark ? '#1A221D' : '#FFFFFF')
      : (dark ? '#161619' : '#F7F6F2')

  const targetX = placement.x - outerW / 2
  const targetY = placement.y - size / 2 + (hover && !REDUCED_MOTION ? -3 : 0)

  return (
    <PaintTranslate
      initial={false}
      animate={{ translateX: targetX, translateY: targetY }}
      transition={REDUCED_MOTION || !PATCHED_NATIVE ? { duration: 0 } : ORBIT_SPRING}
      style={{ position: 'absolute', left: 0, top: 0, width: outerW, display: 'flex', flexDirection: 'column', alignItems: 'center' }}
    >
      {isDefault && (
        <div
          style={{
            position: 'absolute',
            top: -23,
            height: 18,
            paddingLeft: 8,
            paddingRight: 8,
            borderRadius: 9,
            backgroundColor: dark ? KOKO_COLORS.lime : '#526D28',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
          }}
        >
          <Label color={dark ? '#141414' : '#FFFFFF'} size={9.5} lineHeight={14} weight={700} style={{ whiteSpace: 'nowrap' }}>
            DEFAULT
          </Label>
        </div>
      )}

      <div
        testId={`agent-${agent.kind}`}
        role="button"
        tabIndex={0}
        aria-label={`${agent.name}, ${STATE_WORD[agent.state]}${isDefault ? ', default' : ''}`}
        aria-pressed={selected}
        onClick={handleClick}
        onKeyDown={(e) => {
          if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); onSelect() }
          else if ((e.key === 'd' || e.key === 'D') && agent.state === 'ready') { e.preventDefault(); onPromoteDefault() }
        }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        paintTransform={pressTransform(true, 0.96)}
        style={{
          position: 'relative',
          width: size,
          height: size,
          borderRadius: capRadius,
          backgroundColor: cardBg,
          borderWidth: selected || isDefault ? 1.5 : 1,
          borderColor: selected ? (dark ? KOKO_COLORS.lime : '#0169CC') : tone.ring,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'pointer',
          focusVisible: { outlineWidth: 2, outlineColor: t.accentBlue, outlineOffset: 4 },
        }}
      >
        {(selected || isDefault) && (
          <div
            style={{
              position: 'absolute',
              left: -5,
              top: -5,
              right: -5,
              bottom: -5,
              borderRadius: capRadius + 5,
              borderWidth: 1.2,
              borderColor: selected ? (dark ? KOKO_COLORS.lime : '#0169CC') : tone.ring,
              opacity: selected ? 0.8 : 0.45,
              pointerEvents: 'none',
            }}
          />
        )}

        <div style={{ display: 'flex', opacity: missing ? 0.42 : checking ? 0.6 : 1, pointerEvents: 'none' }}>
          <ProviderMark kind={agent.kind} size={size >= 60 ? 28 : 24} />
        </div>

        {checking && (
          <div style={{ position: 'absolute', right: 4, bottom: 4, width: 18, height: 18, borderRadius: 9, backgroundColor: cardBg, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
            <Spinner size={12} />
          </div>
        )}

        {accountCount >= 2 && (
          <div
            testId={`agent-moons-${agent.kind}`}
            style={{
              position: 'absolute',
              right: -12,
              top: -7,
              height: 18,
              paddingLeft: 5,
              paddingRight: 6,
              borderRadius: 9,
              backgroundColor: dark ? '#242B1A' : '#E7F1FC',
              borderWidth: 1,
              borderColor: dark ? '#46582D' : '#A8CEF5',
              display: 'flex',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 3,
              pointerEvents: 'none',
            }}
          >
            <div style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: dark ? KOKO_COLORS.lime : '#0169CC' }} />
            <div style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: dark ? '#40C977' : '#526D28' }} />
            <Label color={t.text} size={10} lineHeight={13} weight={700}>{String(accountCount)}</Label>
          </div>
        )}
      </div>

      <div style={{ height: 7 }} />
      <Label
        color={missing ? t.textSecondary : t.text}
        size={size >= 58 ? 12.5 : 11.5}
        lineHeight={16}
        weight={600}
        style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}
      >
        {agent.name}
      </Label>
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 2, pointerEvents: 'none' }}>
        <div style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: tone.dot, flexShrink: 0 }} />
        <Label color={tone.word} size={11} lineHeight={15} weight={500} style={{ whiteSpace: 'nowrap' }}>
          {STATE_WORD[agent.state]}
        </Label>
      </div>
      <div style={{ width: boxX, height: 0 }} />
    </PaintTranslate>
  )
})

function AsciiTether({ from, to, color, tick, isTop }: { from: { x: number; y: number }; to: { x: number; y: number }; color: string; tick: number; isTop: boolean }) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dist = Math.hypot(dx, dy)
  const start = isTop ? 74 : 46
  const end = Math.max(start + 14, dist - 78)
  if (end <= start + 8) return null
  const count = isTop ? 3 : 4
  const glyphs = tetherGlyphs(tick, count)
  return (
    <>
      {glyphs.map((ch, i) => {
        const frac = i / (count - 1)
        const d = start + (end - start) * frac
        const px = from.x + (dx / dist) * d - 4
        const py = from.y + (dy / dist) * d - 7
        return (
          <div key={i} style={{ position: 'absolute', left: px, top: py, opacity: 0.45 + 0.5 * frac, pointerEvents: 'none' }}>
            <Label font={FONT_MONO} size={11} lineHeight={13} weight={600} color={color}>{ch}</Label>
          </div>
        )
      })}
    </>
  )
}

export function OrbitalCapture({
  agents,
  defaultKind,
  selectedKind,
  accountCounts,
  width,
  height,
  active,
  onSelect,
  onPromoteDefault,
  onBackgroundClick,
}: {
  agents: readonly Agent[]
  defaultKind: ProviderKind | null
  selectedKind: ProviderKind | null
  accountCounts: Partial<Record<ProviderKind, number>>
  width: number
  height: number
  active: boolean
  onSelect: (kind: ProviderKind) => void
  onPromoteDefault: (kind: ProviderKind) => void
  onBackgroundClick?: () => void
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const tick = useGargantuaTick(active)
  const geo = useMemo(() => computeOrbitalGeometry(width, height), [width, height])
  const placements = useMemo(() => computeOrbitalPlacements(agents, defaultKind, geo), [agents, defaultKind, geo])
  const readyCount = agents.filter((a) => a.state === 'ready').length
  const defaultAgent = defaultKind ? agents.find((a) => a.kind === defaultKind) : null
  const quietStatus = readyCount > 0
    ? `${readyCount} in orbit${defaultAgent ? ` · ${defaultAgent.name} default` : ''}`
    : agents.some((a) => a.state === 'checking')
      ? 'Checking agents…'
      : 'Select an agent to connect'

  const innerRingColor = dark ? 'rgba(216, 247, 149, 0.28)' : 'rgba(82, 109, 40, 0.26)'
  const outerRingColor = dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(21, 21, 21, 0.12)'
  const innerRingSvg = useMemo(() => orbitEllipseSvg(geo.width, geo.height, geo.cx, geo.cy, geo.innerRx, geo.innerRy, false), [geo])
  const outerRingSvg = useMemo(() => orbitEllipseSvg(geo.width, geo.height, geo.cx, geo.cy, geo.outerRx, geo.outerRy, true), [geo])

  return (
    <div
      testId="onboarding-orbital-stage"
      style={{
        position: 'relative',
        width: geo.width,
        height: geo.height,
        backgroundColor: 'transparent',
        overflow: 'hidden',
        flexShrink: 0,
      }}
    >
      {/* Minimal whisper header */}
      <div style={{ position: 'absolute', left: Math.max(28, Math.round((geo.width - 1080) / 2)), top: 20, display: 'flex', flexDirection: 'column', gap: 3, pointerEvents: 'none' }}>
        <Label color={t.text} size={19} lineHeight={24} weight={600}>Capture your agents</Label>
        <Label color={t.textTertiary} size={12} lineHeight={16}>{quietStatus}</Label>
      </div>

      {/* Transparent click-catcher behind capsules so clicking empty stage dismisses the anchored card */}
      {onBackgroundClick && (
        <div
          aria-hidden="true"
          onClick={onBackgroundClick}
          style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}
        />
      )}

      {/* Concentric orbital rings */}
      <svg source={outerRingSvg} style={{ position: 'absolute', left: 0, top: 0, width: geo.width, height: geo.height, color: outerRingColor, pointerEvents: 'none' }} />
      <svg source={innerRingSvg} style={{ position: 'absolute', left: 0, top: 0, width: geo.width, height: geo.height, color: innerRingColor, pointerEvents: 'none' }} />

      {/* Animated ASCII tethers from every captured inner-orbit agent into the shared GargantuaBackdrop core */}
      {placements.filter((p) => p.ring === 'inner').map((p) => (
        <AsciiTether
          key={`tether:${p.kind}`}
          from={{ x: p.x, y: p.y }}
          to={{ x: geo.cx, y: geo.cy }}
          color={p.isDefault ? (dark ? KOKO_COLORS.lime : '#526D28') : (dark ? '#40C977' : '#008A38')}
          tick={tick}
          isTop={p.isDefault}
        />
      ))}

      {/* Orbital agent capsules */}
      {placements.map((placement) => {
        const agent = agents.find((a) => a.kind === placement.kind)
        if (!agent) return null
        return (
          <Capsule
            key={agent.kind}
            agent={agent}
            placement={placement}
            selected={selectedKind === agent.kind}
            accountCount={accountCounts[agent.kind] ?? 0}
            onSelect={() => onSelect(agent.kind)}
            onPromoteDefault={() => onPromoteDefault(agent.kind)}
          />
        )
      })}

      {/* Minimal bottom-left key */}
      <div style={{ position: 'absolute', left: 28, bottom: 20, display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 14, pointerEvents: 'none' }}>
        <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dark ? KOKO_COLORS.lime : '#526D28' }} />
          <Label color={t.textTertiary} size={11} lineHeight={15}>Active</Label>
        </div>
        <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <div style={{ width: 6, height: 6, borderRadius: 3, borderWidth: 1, borderColor: t.textTertiary }} />
          <Label color={t.textTertiary} size={11} lineHeight={15}>Outer</Label>
        </div>
      </div>
    </div>
  )
}

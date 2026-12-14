export type EffortTierId = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'ultracode' | 'ultra' | 'persistent'

export interface EffortTierStyle {
  tier: EffortTierId
  /** High-contrast foreground for labels, icons, and active pills (calibrated per surface theme). */
  accent: string
  /** Leading edge of the slider track gradient capsule. */
  fillStart: string
  /** Trailing zenith edge of the slider track gradient capsule. */
  fillEnd: string
  /** Soft translucent wash behind active badges and pills. */
  pillBg: string
  /** Trailing translucent wash for two-stop pill gradients (UltraCode boost chip). */
  pillBgEnd: string
  /** Crisp perimeter border for active tier badges and pills. */
  pillBorder: string
  /** Ambient halo color under the slider thumb and surge sweep. */
  glow: string
  /** Primary incandescent spark core color during tier-up cascades. */
  sparkPrimary: string
  /** Secondary prism spark highlight color during multi-tier jumps or UltraCode peaks. */
  sparkSecondary: string
}

export interface BurstParticle {
  angleDeg: number
  dx: number
  dy: number
  width: number
  height: number
  delay: number
  peakScale: number
  secondary: boolean
}

const ultra: EffortTierStyle = {
  tier: 'ultra', accent: '#ff9caf', fillStart: '#500c48', fillEnd: '#e54636',
  pillBg: '#f252721f', pillBgEnd: '#ff865a30', pillBorder: '#ff799477', glow: '#ff597580',
  sparkPrimary: '#fff2b3', sparkSecondary: '#ff82cf',
}
const persistent: EffortTierStyle = {
  tier: 'persistent', accent: '#5ce9cc', fillStart: '#09295b', fillEnd: '#008b81',
  pillBg: '#14b89b1f', pillBgEnd: '#48f6ab30', pillBorder: '#35ebbd77', glow: '#33edc080',
  sparkPrimary: '#deffed', sparkSecondary: '#3bfce1',
}

const DARK_TIERS: Record<EffortTierId, EffortTierStyle> = {
  ultra,
  persistent,
  none: {
    tier: 'none',
    accent: 'oklch(0.77 0.03 240)',
    fillStart: 'oklch(0.49 0.035 240)',
    fillEnd: 'oklch(0.60 0.045 235)',
    pillBg: 'rgba(148, 163, 184, 0.14)',
    pillBgEnd: 'rgba(148, 163, 184, 0.22)',
    pillBorder: 'rgba(148, 163, 184, 0.28)',
    glow: 'rgba(148, 163, 184, 0.34)',
    sparkPrimary: '#E2E8F0',
    sparkSecondary: '#94A3B8',
  },
  low: {
    tier: 'low',
    accent: 'oklch(0.79 0.125 172)',
    fillStart: 'oklch(0.55 0.13 178)',
    fillEnd: 'oklch(0.69 0.14 166)',
    pillBg: 'rgba(45, 212, 191, 0.14)',
    pillBgEnd: 'rgba(16, 185, 129, 0.22)',
    pillBorder: 'rgba(45, 212, 191, 0.32)',
    glow: 'rgba(45, 212, 191, 0.42)',
    sparkPrimary: '#99F6E4',
    sparkSecondary: '#2DD4BF',
  },
  medium: {
    tier: 'medium',
    accent: 'oklch(0.78 0.12 252)',
    fillStart: 'oklch(0.55 0.15 256)',
    fillEnd: 'oklch(0.68 0.155 242)',
    pillBg: 'rgba(96, 165, 250, 0.15)',
    pillBgEnd: 'rgba(56, 189, 248, 0.24)',
    pillBorder: 'rgba(96, 165, 250, 0.34)',
    glow: 'rgba(96, 165, 250, 0.46)',
    sparkPrimary: '#BFDBFE',
    sparkSecondary: '#60A5FA',
  },
  high: {
    tier: 'high',
    accent: 'oklch(0.83 0.145 78)',
    fillStart: '#74223e',
    fillEnd: '#ed7815',
    pillBg: 'rgba(251, 191, 36, 0.16)',
    pillBgEnd: 'rgba(245, 158, 11, 0.26)',
    pillBorder: 'rgba(251, 191, 36, 0.36)',
    glow: 'rgba(251, 191, 36, 0.48)',
    sparkPrimary: '#FDE68A',
    sparkSecondary: '#F59E0B',
  },
  xhigh: {
    tier: 'xhigh',
    accent: '#67deff',
    fillStart: '#0d163d',
    fillEnd: '#006ca6',
    pillBg: 'rgba(56, 189, 248, 0.16)',
    pillBgEnd: 'rgba(37, 99, 235, 0.26)',
    pillBorder: 'rgba(56, 189, 248, 0.38)',
    glow: 'rgba(56, 189, 248, 0.46)',
    sparkPrimary: '#efffff',
    sparkSecondary: '#53d9ff',
  },
  ultracode: {
    tier: 'ultracode',
    accent: 'oklch(0.81 0.18 310)',
    fillStart: '#32186d',
    fillEnd: '#bb3ac7',
    pillBg: 'rgba(217, 70, 239, 0.18)',
    pillBgEnd: 'rgba(139, 92, 246, 0.26)',
    pillBorder: 'rgba(232, 121, 249, 0.44)',
    glow: 'rgba(232, 121, 249, 0.56)',
    sparkPrimary: '#F5D0FE',
    sparkSecondary: '#A78BFA',
  },
}

const LIGHT_TIERS: Record<EffortTierId, EffortTierStyle> = {
  ultra: { ...ultra, accent: '#ad2151' },
  persistent: { ...persistent, accent: '#006358' },
  none: {
    tier: 'none',
    accent: 'oklch(0.45 0.04 240)',
    fillStart: 'oklch(0.55 0.045 240)',
    fillEnd: 'oklch(0.64 0.05 235)',
    pillBg: 'rgba(100, 116, 139, 0.10)',
    pillBgEnd: 'rgba(100, 116, 139, 0.18)',
    pillBorder: 'rgba(100, 116, 139, 0.24)',
    glow: 'rgba(100, 116, 139, 0.28)',
    sparkPrimary: '#64748B',
    sparkSecondary: '#94A3B8',
  },
  low: {
    tier: 'low',
    accent: 'oklch(0.45 0.125 174)',
    fillStart: 'oklch(0.54 0.135 178)',
    fillEnd: 'oklch(0.64 0.14 166)',
    pillBg: 'rgba(13, 148, 136, 0.10)',
    pillBgEnd: 'rgba(5, 150, 105, 0.18)',
    pillBorder: 'rgba(13, 148, 136, 0.28)',
    glow: 'rgba(13, 148, 136, 0.30)',
    sparkPrimary: '#0D9488',
    sparkSecondary: '#2DD4BF',
  },
  medium: {
    tier: 'medium',
    accent: 'oklch(0.48 0.165 254)',
    fillStart: 'oklch(0.53 0.17 256)',
    fillEnd: 'oklch(0.63 0.16 244)',
    pillBg: 'rgba(37, 99, 235, 0.10)',
    pillBgEnd: 'rgba(14, 165, 233, 0.18)',
    pillBorder: 'rgba(37, 99, 235, 0.28)',
    glow: 'rgba(37, 99, 235, 0.32)',
    sparkPrimary: '#2563EB',
    sparkSecondary: '#60A5FA',
  },
  high: {
    tier: 'high',
    accent: 'oklch(0.49 0.155 68)',
    fillStart: '#74223e',
    fillEnd: '#ed7815',
    pillBg: 'rgba(217, 119, 6, 0.12)',
    pillBgEnd: 'rgba(234, 88, 12, 0.20)',
    pillBorder: 'rgba(217, 119, 6, 0.32)',
    glow: 'rgba(217, 119, 6, 0.34)',
    sparkPrimary: '#D97706',
    sparkSecondary: '#FBBF24',
  },
  xhigh: {
    tier: 'xhigh',
    accent: '#006483',
    fillStart: '#0d163d',
    fillEnd: '#006ca6',
    pillBg: 'rgba(2, 132, 199, 0.11)',
    pillBgEnd: 'rgba(37, 99, 235, 0.20)',
    pillBorder: 'rgba(2, 132, 199, 0.30)',
    glow: 'rgba(2, 132, 199, 0.36)',
    sparkPrimary: '#efffff',
    sparkSecondary: '#53d9ff',
  },
  ultracode: {
    tier: 'ultracode',
    accent: 'oklch(0.48 0.21 304)',
    fillStart: '#32186d',
    fillEnd: '#bb3ac7',
    pillBg: 'rgba(147, 51, 234, 0.12)',
    pillBgEnd: 'rgba(219, 39, 119, 0.20)',
    pillBorder: 'rgba(147, 51, 234, 0.34)',
    glow: 'rgba(147, 51, 234, 0.38)',
    sparkPrimary: '#9333EA',
    sparkSecondary: '#EC4899',
  },
}

const SLUG_TIER: Record<string, EffortTierId> = {
  off: 'none',
  none: 'none',
  minimal: 'none',
  low: 'low',
  medium: 'medium',
  default: 'medium',
  standard: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'ultracode',
  ultra: 'ultra',
  persistent: 'persistent',
  ultracode: 'ultracode',
  ultrathink: 'ultracode',
  peak: 'ultracode',
}

const BY_RATIO: readonly EffortTierId[] = ['low', 'medium', 'high', 'xhigh', 'ultracode']

export function resolveEffortTier(effort: string, index: number, total: number): EffortTierId {
  const key = effort.trim().toLowerCase().replace(/[\s_-]+/g, '')
  const mapped = SLUG_TIER[key]
  if (mapped) return mapped
  if (total <= 1) return 'medium'
  const ratio = Math.min(1, Math.max(0, index / (total - 1)))
  return BY_RATIO[Math.round(ratio * (BY_RATIO.length - 1))]!
}

/** Colors calibrated for `dark` (`true` on dark surface, `false` on light surface). */
export function effortTierStyle(effort: string, index: number, total: number, dark: boolean): EffortTierStyle {
  const tier = resolveEffortTier(effort, index, total)
  return (dark ? DARK_TIERS : LIGHT_TIERS)[tier]
}

export function fastModeStyle(dark: boolean) {
  return dark
    ? { accent: 'oklch(0.84 0.15 86)', bg: 'rgba(250, 204, 21, 0.16)', border: 'rgba(250, 204, 21, 0.38)' }
    : { accent: 'oklch(0.50 0.15 76)', bg: 'rgba(217, 119, 6, 0.12)', border: 'rgba(217, 119, 6, 0.32)' }
}

export function tierStepDirection(prevIndex: number, nextIndex: number): 'up' | 'down' | 'same' {
  if (nextIndex > prevIndex) return 'up'
  if (nextIndex < prevIndex) return 'down'
  return 'same'
}

/** Normalized kinetic energy `[0.45..1.0]` scaling ring spread, spark speed, and kick amplitude on tier-up. */
export function tierUpIntensity(nextIndex: number, maxIndex: number, delta: number): number {
  if (maxIndex <= 0 || delta <= 0) return 0
  const levelRatio = Math.min(1, Math.max(0, nextIndex / maxIndex))
  const jumpBonus = Math.min(0.28, (delta - 1) * 0.1)
  return Math.min(1, Number((0.46 + levelRatio * 0.42 + jumpBonus).toFixed(3)))
}

/** Deterministic radial spark geometry for compositor-only `paintTransform` bursts (8-10 sparks). */
export function burstParticles(intensity: number): BurstParticle[] {
  const clamped = Math.min(1, Math.max(0.2, intensity))
  const count = clamped >= 0.85 ? 10 : 8
  const list: BurstParticle[] = []
  for (let i = 0; i < count; i++) {
    // Skew upward/forward slightly so the radial burst clears the slider bottom edge gracefully.
    const angleDeg = -165 + (i * 360) / count + (i % 2 === 0 ? -7 : 7)
    const rad = (angleDeg * Math.PI) / 180
    const dist = 20 + clamped * (i % 2 === 0 ? 28 : 19)
    list.push({
      angleDeg: Number(angleDeg.toFixed(1)),
      dx: Number((Math.cos(rad) * dist).toFixed(2)),
      dy: Number((Math.sin(rad) * dist * 0.78).toFixed(2)),
      width: i % 2 === 0 ? 8 : 5,
      height: i % 2 === 0 ? 3 : 3,
      delay: Number(((i % 3) * 0.018).toFixed(3)),
      peakScale: Number((1.05 + clamped * 0.45).toFixed(2)),
      secondary: i % 2 === 1,
    })
  }
  return list
}

const EFFORT_DESCRIPTION: Record<EffortTierId, string> = {
  none: 'Direct response with no extra reasoning budget — lowest latency.',
  low: 'Light reasoning pass for quick edits and straightforward tasks.',
  medium: 'Balanced reasoning depth and speed for everyday engineering.',
  high: 'Thorough multi-step reasoning for refactors, debugging, and design.',
  xhigh: 'Extended verification and edge-case exploration for complex work.',
  ultracode: 'Maximum reasoning effort.',
  ultra: 'More reasoning time for difficult tasks.',
  persistent: 'Keep working through longer tasks and setbacks.',
}

export function effortDescription(effort: string): string {
  return EFFORT_DESCRIPTION[resolveEffortTier(effort, 2, 5)]
}

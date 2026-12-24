// Renders the active window or draft background (gradient, image, or Tier A live canvas).
// Strictly non-interactive (`pointerEvents: 'none'`) and sits behind the translucent coat.
import { existsSync } from 'node:fs'
import { useEffect, useRef, type ReactNode } from 'react'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { useTheme } from '../ui.tsx'
import { LiveCanvas } from './LiveCanvas.tsx'
import { LIVE_BYTES, LIVE_HEIGHT, LIVE_WIDTH, renderGradientFrame } from './liveEngine.ts'
import type { BackgroundConfig, GradientBackground } from './model.ts'
import { useImageFrames } from './useImageFrames.tsx'

const FILL = {
  position: 'absolute' as const,
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
  pointerEvents: 'none' as const,
}

export function GradientLayer({ gradient, opacity = 1 }: { gradient: GradientBackground; opacity?: number }) {
  const stops = gradient.stops
  if (stops.length === 2) {
    return (
      <div
        style={{
          ...FILL,
          opacity,
          background: {
            type: 'linear-gradient',
            angle: gradient.angle,
            stops: [
              { color: stops[0], position: 0 },
              { color: stops[1], position: 1 },
            ],
          },
        }}
      />
    )
  }
  return <MultiStopGradient gradient={gradient} opacity={opacity} />
}

function MultiStopGradient({ gradient, opacity }: { gradient: GradientBackground; opacity: number }) {
  const frames = useImageFrames({ ...FILL, width: '100%', height: '100%', opacity })
  const bufRef = useRef<Buffer | null>(null)
  const s0 = gradient.stops[0]
  const s1 = gradient.stops[1]
  const s2 = gradient.stops[2] ?? s1

  useEffect(() => {
    let buf = bufRef.current
    if (!buf) {
      buf = Buffer.alloc(LIVE_BYTES)
      bufRef.current = buf
    }
    renderGradientFrame(buf, LIVE_WIDTH, LIVE_HEIGHT, gradient.angle, [s0, s1, s2])
    frames.push(LIVE_WIDTH, LIVE_HEIGHT, buf)
  }, [gradient.angle, s0, s1, s2])

  return <>{frames.layers}</>
}

function BlurWrap({ blur, children }: { blur: number; children: ReactNode }) {
  if (blur <= 0 || !PATCHED_NATIVE) return <>{children}</>
  // Slight scale prevents transparent edge bleed around blurred bitmaps.
  const scale = 1 + Math.min(0.18, blur * 0.004)
  return (
    <div
      paintTransform={{ initial: false, animate: { blur, scale }, transition: { duration: 0 } }}
      style={{ ...FILL, overflow: 'hidden' }}
    >
      {children}
    </div>
  )
}

export function WindowBackground({ config }: { config: BackgroundConfig }) {
  const t = useTheme()
  if (config.kind === 'none') return null
  const opacity = Math.max(0, Math.min(1, config.opacity / 100))

  if (config.kind === 'gradient') {
    return (
      <div testId="window-background" style={{ ...FILL, overflow: 'hidden' }}>
        <GradientLayer gradient={config.gradient} opacity={opacity} />
      </div>
    )
  }

  if (config.kind === 'image') {
    const img = config.image
    if (!img || !existsSync(img.path)) return null
    return (
      <div testId="window-background" style={{ ...FILL, overflow: 'hidden' }}>
        <BlurWrap blur={config.blur}>
          <img
            src={img.path}
            alt=""
            objectFit={img.fit}
            style={{ width: '100%', height: '100%', opacity, pointerEvents: 'none' }}
          />
        </BlurWrap>
      </div>
    )
  }

  return (
    <div testId="window-background" style={{ ...FILL, overflow: 'hidden' }}>
      <BlurWrap blur={config.blur}>
        <LiveCanvas
          config={config.live}
          variant={t.variant}
          surfaceHex={t.surface}
          accentHex={t.accentColor}
          skillHex={t.v('--color-accent-purple')}
          opacity={opacity}
        />
      </BlurWrap>
    </div>
  )
}

function surfaceScrim(hex: string, alpha: number): string {
  const h = hex.trim().replace('#', '')
  if (h.length >= 6 && /^[0-9a-fA-F]{6}/.test(h)) {
    const r = parseInt(h.slice(0, 2), 16)
    const g = parseInt(h.slice(2, 4), 16)
    const b = parseInt(h.slice(4, 6), 16)
    return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`
  }
  const m = hex.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
  if (m) return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`
  return `rgba(21, 21, 21, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`
}

export function DraftBackground({ config }: { config: BackgroundConfig }) {
  const t = useTheme()
  if (config.kind === 'none') return null
  return (
    <div testId="draft-background" style={{ ...FILL, overflow: 'hidden' }}>
      <WindowBackground config={config} />
      <div style={{ ...FILL, backgroundColor: surfaceScrim(t.surface, config.scrimOpacity / 100) }} />
    </div>
  )
}

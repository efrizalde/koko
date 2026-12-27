// React wrapper for the Tier A procedural BGRA live background engine.
// Uploads frames at ~24 fps via `ImgInstance.setImagePixels(..., { format: 'bgra' })`,
// pauses when hidden/unfocused, and holds a calm static frame under Reduce Motion.
import { useEffect, useRef } from 'react'
import { onFrame } from '../native/frame.ts'
import { isWindowVisible } from '../native/visibility.ts'
import { onWindowStateChange, windowStateReport } from '../native/windowState.ts'
import type { ThemeVariant } from '../platform/translucency.ts'
import { useApp } from '../state.ts'
import { REDUCED_MOTION } from '../ui.tsx'
import { LIVE_BYTES, LIVE_HEIGHT, LIVE_WIDTH, renderLiveFrame } from './liveEngine.ts'
import type { LiveBackground } from './model.ts'
import { useImageFrames } from './useImageFrames.tsx'

const TARGET_FRAME_MS = 1000 / 24
const MAX_STEP_SEC = 0.1

export interface LiveCanvasProps {
  config: LiveBackground
  variant: ThemeVariant
  surfaceHex: string
  accentHex: string
  skillHex: string
  opacity?: number
  /** Render a single static preview frame (used in Settings cards). */
  staticPreview?: boolean
  previewTimeSec?: number
}

function LiveCanvasInner({
  config,
  variant,
  surfaceHex,
  accentHex,
  skillHex,
  opacity = 1,
  staticPreview = false,
  previewTimeSec = 1.4,
  hasRunning,
  hasAttention,
}: LiveCanvasProps & { hasRunning: boolean; hasAttention: boolean }) {
  const frames = useImageFrames({ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', opacity, pointerEvents: 'none' })
  const bufferRef = useRef<Buffer | null>(null)
  const elapsedRef = useRef(previewTimeSec)
  const lastFrameMsRef = useRef(0)
  const lastUploadMsRef = useRef(0)
  const agentEnergyRef = useRef(hasRunning ? 1 : 0)
  const attentionEnergyRef = useRef(hasAttention ? 1 : 0)

  const latestRef = useRef({ config, variant, surfaceHex, accentHex, skillHex, hasRunning, hasAttention })
  latestRef.current = { config, variant, surfaceHex, accentHex, skillHex, hasRunning, hasAttention }

  const drawFrame = () => {
    let buf = bufferRef.current
    if (!buf) {
      buf = Buffer.alloc(LIVE_BYTES)
      bufferRef.current = buf
    }
    const cur = latestRef.current
    renderLiveFrame(buf, LIVE_WIDTH, LIVE_HEIGHT, {
      preset: cur.config.preset,
      variant: cur.variant,
      timeSec: elapsedRef.current,
      intensity: cur.config.intensity / 100,
      surfaceHex: cur.surfaceHex,
      accentHex: cur.accentHex,
      skillHex: cur.skillHex,
      agentEnergy: cur.config.reactive ? agentEnergyRef.current : 0,
      attentionEnergy: cur.config.reactive ? attentionEnergyRef.current : 0,
    })
    frames.push(LIVE_WIDTH, LIVE_HEIGHT, buf)
  }

  // Paint immediately on mount and whenever static appearance inputs change.
  useEffect(() => {
    if (staticPreview) elapsedRef.current = previewTimeSec
    drawFrame()
  }, [config.preset, config.intensity, config.reactive, variant, surfaceHex, accentHex, skillHex, staticPreview, previewTimeSec])

  useEffect(() => {
    if (staticPreview || REDUCED_MOTION) return
    lastFrameMsRef.current = performance.now()
    lastUploadMsRef.current = 0

    const isFocused = () => {
      if (!latestRef.current.config.pauseWhenUnfocused) return true
      const report = windowStateReport()
      return report ? report.focused !== false : true
    }

    const offState = onWindowStateChange(() => {
      if (isWindowVisible() && isFocused()) {
        lastFrameMsRef.current = performance.now()
        drawFrame()
      }
    })

    const offFrame = onFrame((now) => {
      if (!isWindowVisible() || !isFocused()) {
        lastFrameMsRef.current = now
        return
      }
      if (now - lastUploadMsRef.current < TARGET_FRAME_MS) return
      const dt = Math.min(MAX_STEP_SEC, Math.max(0, (now - lastFrameMsRef.current) / 1000))
      lastFrameMsRef.current = now
      lastUploadMsRef.current = now

      const cur = latestRef.current
      const speed = cur.config.speed / 100
      elapsedRef.current += dt * speed

      // Smoothly ease agent and approval energy so transitions never jump.
      const targetAgent = cur.config.reactive && cur.hasRunning ? 1 : 0
      const targetAttention = cur.config.reactive && cur.hasAttention ? 1 : 0
      const ease = Math.min(1, dt * 2.5)
      agentEnergyRef.current += (targetAgent - agentEnergyRef.current) * ease
      attentionEnergyRef.current += (targetAttention - attentionEnergyRef.current) * ease

      drawFrame()
    })

    return () => {
      offFrame()
      offState()
    }
  }, [staticPreview])

  return <>{frames.layers}</>
}

function ReactiveLiveCanvas(props: LiveCanvasProps) {
  const hasRunning = useApp((s) => s.threads.some((th) => th.status === 'running'))
  const hasAttention = useApp((s) => s.threads.some((th) => th.status === 'awaiting-approval'))
  return <LiveCanvasInner {...props} hasRunning={hasRunning} hasAttention={hasAttention} />
}

export function LiveCanvas(props: LiveCanvasProps) {
  if (props.staticPreview) {
    return <LiveCanvasInner {...props} hasRunning={false} hasAttention={false} />
  }
  return <ReactiveLiveCanvas {...props} />
}

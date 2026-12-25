// Step 0 (Welcome): the Interstellar-inspired Gargantua ASCII black hole above a quiet editorial lockup.
// Pressing Enter or clicking "Set up Koko" glides Gargantua into Step 1's Orbital Capture stage.
import { useWindowSize } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { Button } from '../kit/Button.tsx'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { EASE, SCALE } from '../motion/kit.tsx'
import { pressTransform } from '../motion/press.ts'
import { Label, LOGO_SVG, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { finishFlow, flow, goFrom, useFlow } from './flow.ts'
import { bez, In } from './motion.tsx'
import { createPress } from './once.ts'
import { SceneHeading } from './sceneKit.tsx'

const HEADLINE = 'Run coding agents in parallel.'
const SUBLINE = 'Claude Code, Codex, OpenCode, Cursor, Antigravity, and ACP agents in one quiet workbench.'
const RUN_KEY = process.platform === 'darwin' ? 'Return' : 'Enter'

export function Hero() {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 300 })
  const width = size?.width ?? 1280
  const height = size?.height ?? 800
  const current = useFlow((s) => s.scene === 'hero')
  const [pressed, setPressed] = useState(false)
  const press = useRef(createPress(500)).current

  const start = useRef(() => {})
  start.current = () => {
    press(() => {
      setPressed(true)
      setTimeout(() => {
        setPressed(false)
        flow.set({ introPlayed: true })
        goFrom('hero', 'agents')
      }, 80)
    })
  }

  useEffect(() => {
    if (!current) return
    return addWindowKeyHandler((event) => {
      if (event.key === 'enter' && !event.modifiers?.cmd && !event.modifiers?.ctrl) {
        start.current()
        return true
      }
      return false
    })
  }, [current])

  const compact = width < 1040 || height < 720
  const headSize = compact ? 36 : 46
  const dark = t.variant === 'dark'
  const brandColor = dark ? KOKO_COLORS.lime : '#526D28'
  const ctaBg = dark ? KOKO_COLORS.lime : KOKO_COLORS.carbon
  const ctaFg = dark ? '#141414' : '#FFFFFF'
  const kbdBg = dark ? '#1E2414' : '#2C2C2C'
  const kbdFg = dark ? KOKO_COLORS.lime : '#E5E5E5'
  const scrimColor = dark ? '#0B0B0C' : KOKO_COLORS.bone
  const scrimW = Math.min(860, width - 32)
  const scrimH = compact ? 340 : 390
  const scrimSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${scrimW} ${scrimH}"><defs><radialGradient id="g" cx="50%" cy="54%" r="50%"><stop offset="0%" stop-color="#000" stop-opacity="0.94"/><stop offset="56%" stop-color="#000" stop-opacity="0.72"/><stop offset="100%" stop-color="#000" stop-opacity="0"/></radialGradient></defs><rect width="${scrimW}" height="${scrimH}" fill="url(#g)"/></svg>`

  return (
    <div
      testId="onboarding-hero"
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'flex-end',
        paddingTop: 24,
        paddingBottom: compact ? 42 : 64,
        paddingLeft: 32,
        paddingRight: 32,
      }}
    >
      {/* Edge-less radial scrim behind the quiet bottom lockup so copy stays crisp across all B-roll angles */}
      <svg
        source={scrimSvg}
        style={{
          position: 'absolute',
          left: Math.round((width - scrimW) / 2),
          bottom: Math.max(0, (compact ? 42 : 64) - 42),
          width: scrimW,
          height: scrimH,
          color: scrimColor,
          pointerEvents: 'none',
        }}
      />

      <div
        style={{
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
        }}
      >

        <In delay={0.08} y={10} style={{ alignItems: 'center' }}>
          <svg source={LOGO_SVG} style={{ width: 32, height: 32, color: brandColor, pointerEvents: 'none' }} />
        </In>

        <div style={{ height: 14 }} />

        <SceneHeading id="hero" label={HEADLINE}>
          <Label
            color={t.text}
            size={headSize}
            lineHeight={Math.round(headSize * 1.12)}
            weight={700}
            style={{ textAlign: 'center' }}
          >
            {HEADLINE}
          </Label>
        </SceneHeading>

        <div style={{ height: 12 }} />

        <In delay={0.14} y={8} style={{ alignItems: 'center', maxWidth: 600 }}>
          <Label color={t.textSecondary} size={15.5} lineHeight={23} style={{ textAlign: 'center', width: Math.min(600, width - 64) }}>
            {SUBLINE}
          </Label>
        </In>

        <div style={{ height: compact ? 20 : 28 }} />

        <In delay={0.2} y={8} style={{ alignItems: 'center', gap: 14 }}>
          <div
            testId="onboarding-start"
            role="button"
            tabIndex={0}
            aria-label={`Set up Koko, press ${RUN_KEY}`}
            onClick={() => start.current()}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') start.current() }}
            paintTransform={pressed && PATCHED_NATIVE && !REDUCED_MOTION
              ? { initial: false, animate: { scale: SCALE.press }, transition: { duration: 0.08, ease: bez(EASE.out) }, retain: true }
              : pressTransform(true, SCALE.press)}
            style={{
              display: 'flex',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 14,
              height: 44,
              paddingLeft: 22,
              paddingRight: 12,
              borderRadius: 22,
              backgroundColor: ctaBg,
              cursor: 'pointer',
              focusVisible: { outlineWidth: 2, outlineColor: t.accentBlue, outlineOffset: 3 },
            }}
          >
            <Label color={ctaFg} size={14.5} lineHeight={20} weight={600} style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}>
              Set up Koko
            </Label>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                height: 22,
                paddingLeft: 8,
                paddingRight: 8,
                borderRadius: 6,
                backgroundColor: kbdBg,
                pointerEvents: 'none',
              }}
            >
              <Label color={kbdFg} size={11} lineHeight={15} weight={500} style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}>
                {RUN_KEY}
              </Label>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Button testId="onboarding-connect" variant="ghost" size="sm" onClick={() => showEnvironmentDialog({ kind: 'add' })}>
              Connect to another machine
            </Button>
            <Label color={t.textTertiary} size={12} lineHeight={16}>·</Label>
            <Button testId="onboarding-skip-hero" variant="ghost" size="sm" onClick={() => finishFlow('later', null)}>
              Skip to workspace
            </Button>
          </div>
        </In>
      </div>

      <div style={{ position: 'absolute', right: 24, bottom: 18, pointerEvents: 'none' }}>
        <Label color={t.textTertiary} size={11} lineHeight={15}>
          {REDUCED_MOTION ? 'ASCII still · Reduce Motion active' : '12 fps B-roll ASCII · pauses on Reduce Motion'}
        </Label>
      </div>
    </div>
  )
}

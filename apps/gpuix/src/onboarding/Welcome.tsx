// The first-run surface: one window-sized layer over the app shell, mounted while the flow is open.
// Hero opens on a pure obsidian/bone void with the Interstellar Gargantua ASCII black hole; Steps 1–4 share a calm
// persistent top step bar so every step is directly jumpable or skippable.
import type { PaintTransformProps } from '@gpuix/native/host'
import { useEffect, useRef, useState } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { EASE } from '../motion/tokens.ts'
import { Presence, type Exit } from '../motion/Presence.tsx'
import { FILL_ISLAND, ISLAND } from '../MatrixLoader.tsx'
import { TITLEBAR } from '../nav/TitleBar.tsx'
import { useWindowControlsLayout, WindowControls } from '../nav/WindowControls.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { useApp } from '../state.ts'
import { Label, LOGO_SVG, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { AgentsScene } from './AgentsScene.tsx'
import { ConnectScene } from './ConnectScene.tsx'
import { GargantuaBackdrop } from './Gargantua.tsx'
import { Hero } from './Hero.tsx'
import { ProjectsScene } from './ProjectsScene.tsx'
import { StyleScene } from './StyleScene.tsx'
import {
  SCENE_ORDER,
  SCENE_TITLE,
  STEP_SCENES,
  finishFlow,
  flow,
  go,
  noteReturningUser,
  openFlow,
  useFlow,
  wantsOnboarding,
  type SceneId,
} from './flow.ts'
import './lifecycle.ts'
import { magnetPointer } from './magnet.ts'
import { bez } from './motion.tsx'

export const STEP_BAR_H = 52

/** Whether the layer should be on screen: the gate, latched while the flow runs. Opens the flow the first time it says yes. */
export function useOnboardingGate(): boolean {
  const input = {
    listsLoaded: useApp((s) => s.listsLoaded),
    connected: useApp((s) => s.status === 'open'),
    projects: useApp((s) => s.projects.length),
    threads: useApp((s) => s.threads.length),
    threadOpen: useApp((s) => s.selectedId !== null),
  }
  const open = useFlow((s) => s.open)
  const want = wantsOnboarding(input)
  useEffect(() => {
    if (want && !open) openFlow()
    else if (input.listsLoaded && !want) noteReturningUser(input)
  }, [want, open, input.listsLoaded, input.projects, input.threads])
  return open || want
}

/** The layer itself. `App.tsx` mounts it last in the window, under the dialogs and the toaster. */
export function OnboardingLayer({ show }: { show: boolean }) {
  const releasing = useFlow((s) => s.releasing)
  return (
    <IslandPresence show={show} retainAtRest={releasing} exit={{ to: { opacity: 0, scale: 1.015 }, duration: 0.52, ease: EASE.out }}>
      <Welcome />
    </IslandPresence>
  )
}

function IslandPresence({ show, enter, exit, retainAtRest = false, children }: { show: boolean; enter?: PaintTransformProps; exit: Exit; retainAtRest?: boolean; children: React.ReactNode }) {
  const [present, setPresent] = useState(show)
  if (show && !present) setPresent(true)
  if (!present) return null
  return (
    <div style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', flexDirection: 'column', ...(show ? {} : { pointerEvents: 'none' }) }}>
      <div {...FILL_ISLAND} style={{ flexGrow: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <Presence show={show} enter={enter} exit={exit} retainAtRest={retainAtRest} onGone={() => setPresent(false)} style={{ flexGrow: 1, minHeight: 0 }}>
          {children}
        </Presence>
      </div>
    </div>
  )
}

const SCENES: Record<SceneId, () => React.JSX.Element> = {
  hero: Hero,
  agents: AgentsScene,
  projects: ProjectsScene,
  style: StyleScene,
  connect: ConnectScene,
}

function sceneEnter(id: SceneId, dir: 1 | -1, first: boolean, fromHero: boolean): PaintTransformProps | undefined {
  if (!PATCHED_NATIVE || first) return undefined
  if (REDUCED_MOTION) return { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: 0.16, ease: bez(EASE.out) } }
  if (id === 'agents' && dir === 1 && fromHero) {
    // Radiate the orbital rings and minimal HUD outward right as Gargantua flashes and unfurls.
    return {
      initial: { opacity: 0, scale: 0.91 },
      animate: { opacity: 1, scale: 1 },
      origin: [0.5, 0.5],
      transition: { duration: 0.42, delay: 0.34, ease: bez(EASE.out) },
    }
  }
  return {
    initial: { opacity: 0, translateX: dir > 0 ? 22 : -22, scale: 0.99 },
    animate: { opacity: 1, translateX: 0, scale: 1 },
    transition: { duration: 0.36, ease: bez(EASE.out) },
  }
}

const sceneExit = (id: SceneId, dir: 1 | -1): Exit => {
  if (REDUCED_MOTION) return { to: { opacity: 0 }, duration: 0.14 }
  if (id === 'hero') return { to: { opacity: 0, scale: 0.96 }, duration: 0.18, ease: EASE.out }
  return { to: { opacity: 0, translateX: dir > 0 ? -18 : 18 }, duration: 0.22, ease: EASE.out }
}

function SceneLayer({ id }: { id: SceneId }) {
  const current = useFlow((s) => s.scene === id)
  const dir = useFlow((s) => s.dir)
  const fromHero = useFlow((s) => s.visited.hero === true)
  const mounted = useRef(flow.get())
  const View = SCENES[id]
  const first = useRef(id === flow.get().scene && !flow.get().introPlayed && id === 'hero')
  return (
    <IslandPresence show={current} enter={sceneEnter(id, mounted.current.dir, first.current, fromHero)} exit={sceneExit(id, dir)}>
      <View />
    </IslandPresence>
  )
}

function Welcome() {
  const t = useTheme()
  const scene = useFlow((s) => s.scene)
  const isHero = scene === 'hero'
  const isCosmic = scene === 'hero' || scene === 'agents'
  const bg = isCosmic
    ? (t.variant === 'dark' ? '#0B0B0C' : KOKO_COLORS.bone)
    : (t.variant === 'dark' ? '#151515' : KOKO_COLORS.bone)
  const backdropMode = scene === 'hero' ? 'hero' : scene === 'agents' ? 'agents' : 'hidden'

  return (
    <div
      testId="onboarding"
      onMouseMove={(e) => { magnetPointer(e.x ?? null, e.y ?? null) }}
      onMouseLeave={() => { magnetPointer(null, null) }}
      style={{ position: 'relative', flexGrow: 1, minHeight: 0, backgroundColor: bg, overflow: 'hidden' }}
    >
      <GargantuaBackdrop mode={backdropMode} />
      {SCENE_ORDER.map((id) => <SceneLayer key={id} id={id} />)}
      {isHero ? <HeroChrome /> : <StepTopBar />}
    </div>
  )
}

function HeroChrome() {
  return (
    <div {...ISLAND} windowDrag testId="onboarding-chrome" style={{ position: 'absolute', left: 0, top: 0, right: 0, height: TITLEBAR }}>
      <WindowControls side="left" />
      <WindowControls side="right" />
    </div>
  )
}

function StepTopBar() {
  const t = useTheme()
  const c = useControls()
  const scene = useFlow((s) => s.scene)
  const visited = useFlow((s) => s.visited)
  const { leading, trailing } = useWindowControlsLayout()
  const barBg = t.variant === 'dark' ? '#111113' : '#E7E6E0'
  const activeBg = t.variant === 'dark' ? '#232B19' : '#E7F1FC'
  const activeBorder = t.variant === 'dark' ? '#46582D' : '#A8CEF5'
  const activeInk = t.variant === 'dark' ? KOKO_COLORS.lime : '#0169CC'

  return (
    <div
      {...ISLAND}
      windowDrag
      testId="onboarding-chrome"
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        right: 0,
        height: STEP_BAR_H,
        backgroundColor: barBg,
        borderBottomWidth: 1,
        borderColor: t.borderLight,
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
      }}
    >
      <WindowControls side="left" />
      <div
        role="button"
        tabIndex={0}
        aria-label="Back to welcome"
        onClick={() => go('hero')}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') go('hero') }}
        style={{
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          marginLeft: Math.max(18, leading + 12),
          cursor: 'pointer',
          paddingLeft: 4,
          paddingRight: 8,
          height: 30,
          borderRadius: 8,
          hover: { backgroundColor: t.hover },
        }}
      >
        <svg source={LOGO_SVG} style={{ width: 20, height: 20, color: t.variant === 'dark' ? KOKO_COLORS.lime : '#526D28', pointerEvents: 'none' }} />
        <Label color={t.text} size={14} lineHeight={20} weight={600} style={{ pointerEvents: 'none' }}>Koko</Label>
      </div>

      <div style={{ flexGrow: 1 }} />

      <div role="tablist" aria-label="Onboarding steps" style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        {STEP_SCENES.map((id, idx) => {
          const active = scene === id
          const done = !active && (!!visited[id] || STEP_SCENES.indexOf(scene as Exclude<SceneId, 'hero'>) > idx)
          const prefix = done ? '✓ ' : `${idx + 1} `
          return (
            <div
              key={id}
              testId={`onboarding-step-${id}`}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              onClick={() => go(id)}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') go(id) }}
              style={{
                display: 'flex',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                height: 30,
                paddingLeft: 12,
                paddingRight: 12,
                borderRadius: 15,
                cursor: 'pointer',
                backgroundColor: active ? activeBg : 'transparent',
                borderWidth: 1,
                borderColor: active ? activeBorder : 'transparent',
                hover: { backgroundColor: active ? activeBg : t.hover },
                focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 1 },
              }}
            >
              <Label
                color={active ? activeInk : done ? t.text : t.textTertiary}
                size={12}
                lineHeight={16}
                weight={active ? 600 : 500}
                style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}
              >
                {`${prefix}${SCENE_TITLE[id]}`}
              </Label>
            </div>
          )
        })}
      </div>

      <div style={{ flexGrow: 1 }} />

      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, marginRight: Math.max(12, trailing + 10) }}>
        <Button testId="onboarding-skip" variant="ghost" size="sm" onClick={() => finishFlow('later', null)}>Skip setup</Button>
      </div>
      <WindowControls side="right" />
    </div>
  )
}

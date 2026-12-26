// Floating Pal avatar + chip overlay & empty-chat welcome hero (#248 redesign):
// - Active chat: a bigger floating circular avatar centered at the top, with a frosted pill chip directly underneath
//   holding the Pal's name and (only when something active/meaningful is happening) a quiet status line. Chat scrolls
//   cleanly underneath with zero cropping while keeping the name and status 100% readable.
// - Empty chat / first open: big floating avatar + name + intro + starter prompts. No model pick is asked for.
import { useEffect, useState } from 'react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { toggleDock } from '../dock/store.ts'
import { Icon } from '../icons.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'
import { N } from '../nav/glyphs.ts'
import { frostBackdrop, frostFill, frostHoverFill, raisedFill, raisedRim, useGlass } from '../platform/glass.ts'
import { toastProblem } from '../problems/toast.ts'
import { focusPane, requireThreadClient, useApp, usePaneAccess } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { pickPalActivityPhrase, resolvePalActivityCategory } from './activityPhrases.ts'
import { usePalMark } from './marks.tsx'
import { PalAvatar, palStateColor } from './PalAvatar.tsx'
import { PalMenu } from './PalsSection.tsx'

/** Cycles every few seconds while the Pal is actively working so the quiet status stays alive. */
function useActivityTick(active: boolean): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setTick((n) => n + 1), 3500)
    return () => clearInterval(timer)
  }, [active])
  return tick
}

/** Smart status: returns `null` when idle so the chip stays calm and minimal; only shows when active or notable. */
function useSmartStatus(pal: Pal): { ring: ReturnType<typeof usePalMark> | 'idle'; status: string | null } {
  const mark = usePalMark(pal)
  const working = mark === 'working'
  const tick = useActivityTick(working)
  const toolName = useApp((s) => {
    if (!working) return null
    const blocks = s.open.blocks
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]
      if (b && b.kind === 'tool' && !b.complete) return b.call.name
    }
    return null
  })
  const compacting = useApp((s) => {
    if (!working) return false
    const last = s.open.blocks[s.open.blocks.length - 1]
    return last?.kind === 'idle_compaction'
  })

  if (mark === 'error' && pal.attention?.message) {
    return { ring: mark, status: pal.attention.message }
  }
  if (mark === 'paused') {
    return { ring: mark, status: 'Paused' }
  }
  const category = resolvePalActivityCategory({ mark, toolName, compacting })
  if (category === 'idle') {
    return { ring: mark === 'none' ? 'idle' : mark, status: null }
  }
  return { ring: mark === 'none' ? 'idle' : mark, status: pickPalActivityPhrase(category, pal.id, tick) }
}

/**
 * Floating top-center Pal overlay for an active chat:
 * - Bigger floating circular avatar (52px) with subtle state ring and soft elevation
 * - Frosted pill chip right below holding name + optional quiet status (hidden when idle)
 * Click toggles the Pal detail right sidebar; right-click opens the Pal menu.
 */
export function PalFloatingHeader({ pal }: { pal: Pal }) {
  const t = useTheme()
  const g = useGlass()
  const pane = usePaneAccess()
  const dark = t.variant === 'dark'
  const { ring, status } = useSmartStatus(pal)
  const [hover, setHover] = useState(false)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const name = pal.profile.name || 'Untitled Pal'
  const chipRadius = status ? 14 : 999
  const avatarOccludeRef = useWebOcclusionRef(30)
  const chipOccludeRef = useWebOcclusionRef(chipRadius)
  const chipSolid = dark ? 'rgba(28, 28, 30, 0.88)' : 'rgba(255, 255, 255, 0.9)'
  const chipSolidHover = dark ? 'rgba(38, 38, 41, 0.94)' : 'rgba(248, 248, 250, 0.96)'
  const chipBg = hover
    ? frostHoverFill(g, 'menus', chipSolidHover)
    : frostFill(g, 'menus', chipSolid, 'frostMenu')
  const openSidebar = () => {
    focusPane(pane.id)
    toggleDock()
  }

  return (
    <div
      testId="pal-floating-header"
      style={{
        position: 'absolute',
        top: 10,
        left: 0,
        right: 0,
        display: 'flex',
        justifyContent: 'center',
        pointerEvents: 'none',
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={status ? `${name}, ${status}. Open details` : `${name} details`}
        testId="pal-floating-avatar"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={openSidebar}
        onAuxClick={(e: { isRightClick?: boolean; button?: number; x?: number; y?: number }) => {
          if (e.isRightClick || e.button === 2) setMenuAt({ x: e.x ?? 0, y: e.y ?? 0 })
        }}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openSidebar() }}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 6,
          cursor: 'pointer',
          pointerEvents: 'auto',
          maxWidth: 360,
        }}
      >
        <div
          ref={avatarOccludeRef}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 999,
            backgroundColor: t.surface,
            ...(g.on
              ? {}
              : {
                  boxShadow: [
                    { offsetX: 0, offsetY: 6, blurRadius: 18, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.42)' : 'rgba(0, 0, 0, 0.14)' },
                  ],
                }),
          }}
        >
          <PalAvatar pal={pal} size={52} ring={ring} />
        </div>
        <div
          ref={chipOccludeRef}
          testId="pal-floating-chip"
          backdrop={frostBackdrop(g, 'menus', chipRadius)}
          style={{
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 1,
            paddingLeft: 13,
            paddingRight: 13,
            paddingTop: status ? 5 : 4,
            paddingBottom: status ? 6 : 4,
            borderRadius: chipRadius,
            borderWidth: 1,
            borderColor: g.on ? g.frostRim : (hover ? ink(t, dark ? 0.18 : 0.14) : ink(t, dark ? 0.11 : 0.09)),
            backgroundColor: chipBg,
            ...(g.on
              ? {}
              : {
                  boxShadow: [
                    { offsetX: 0, offsetY: 6, blurRadius: 18, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(0, 0, 0, 0.1)' },
                  ],
                }),
            overflow: 'hidden',
            maxWidth: 320,
          }}
        >
          {g.on && <GlassEdge radius={chipRadius} color={g.frostHighlight} />}
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%' }}>
            <Label color={t.text} size={12.5} lineHeight={16} weight={600} truncate>{name}</Label>
            {ring !== 'idle' && (
              <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: palStateColor(t, ring), flexShrink: 0 }} />
            )}
          </div>
          {status && (
            <div testId="pal-activity-status" style={{ display: 'flex', minWidth: 0, maxWidth: '100%' }}>
              <Label color={t.textSecondary} size={11} lineHeight={14} truncate>{status}</Label>
            </div>
          )}
        </div>
      </div>
      {menuAt && <PalMenu at={menuAt} pal={pal} onClose={() => setMenuAt(null)} />}
    </div>
  )
}

function starterPrompts(pal: Pal): readonly string[] {
  if (pal.built_in) {
    return [
      'What can we tackle today?',
      'Remember how I like to work',
      'Help me plan my next task',
    ]
  }
  return [
    `Introduce yourself, ${pal.profile.name || 'Pal'}`,
    'Help me plan what comes next',
    'Remember my preferences',
  ]
}

/** Centered empty-chat hero: the Pal, its status, its introduction and starter prompts. */
export function PalEmptyHero({ pal }: { pal: Pal }) {
  const t = useTheme()
  const g = useGlass()
  const pane = usePaneAccess()
  const dark = t.variant === 'dark'
  const threadId = useApp((s) => s.selectedId)
  const machineId = useApp((s) => s.selectedMachineId)
  const [sendingStarter, setSendingStarter] = useState<string | null>(null)
  const { ring, status } = useSmartStatus(pal)
  const name = pal.profile.name || 'Untitled Pal'
  const intro = pal.profile.description.trim()
  const sendStarter = async (prompt: string) => {
    if (!threadId || sendingStarter) return
    setSendingStarter(prompt)
    try {
      await requireThreadClient(threadId, machineId).call('threads.send', {
        thread_id: threadId,
        message: { parts: [{ type: 'text', text: prompt }] },
      })
    } catch (err) {
      toastProblem(err, { action: `message ${name}` })
    } finally {
      setSendingStarter(null)
    }
  }
  return (
    <div
      testId="pal-empty-hero"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 14,
        paddingLeft: 28,
        paddingRight: 28,
        paddingBottom: 92,
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={`${name} details`}
        testId="pal-empty-avatar"
        onClick={() => {
          focusPane(pane.id)
          toggleDock()
        }}
        onKeyDown={(e) => {
          if (e.key === 'enter' || e.key === 'space') {
            focusPane(pane.id)
            toggleDock()
          }
        }}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
      >
        <PalAvatar pal={pal} size={76} ring={ring} />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, maxWidth: 440 }}>
        <Label color={t.text} size={22} lineHeight={28} weight={600}>
          {name}
        </Label>
        {status && (
          <div testId="pal-activity-status" style={{ display: 'flex' }}>
            <Label color={t.textSecondary} size={12} lineHeight={16}>{status}</Label>
          </div>
        )}
        {intro && (
          <Label color={t.textSecondary} size={13.5} lineHeight={20} style={{ textAlign: 'center', maxWidth: 420 }}>{intro}</Label>
        )}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8, maxWidth: 480 }}>
        {starterPrompts(pal).map((prompt) => {
          const busy = sendingStarter === prompt
          return (
            <div
              key={prompt}
              role="button"
              tabIndex={0}
              aria-label={prompt}
              testId="pal-starter-prompt"
              onClick={() => void sendStarter(prompt)}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') void sendStarter(prompt) }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                height: 30,
                paddingLeft: 12,
                paddingRight: 12,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: raisedRim(g, ink(t, dark ? 0.11 : 0.1)),
                backgroundColor: raisedFill(g, ink(t, dark ? 0.04 : 0.03)),
                cursor: sendingStarter ? 'default' : 'pointer',
                opacity: sendingStarter && !busy ? 0.5 : 1,
                hover: { backgroundColor: raisedFill(g, ink(t, dark ? 0.08 : 0.06), true) },
              }}
            >
              <Label color={t.text} size={12} lineHeight={16} weight={500}>{busy ? 'Sending…' : prompt}</Label>
              <Icon source={N.arrowRight} size={11} color={t.textTertiary} style={{ pointerEvents: 'none' }} />
            </div>
          )
        })}
      </div>
    </div>
  )
}

// The low-memory warning (#493): while macOS reports memory pressure and Koko
// with its agents passes the daemon's high threshold, a card over the content
// names the largest agent threads and links to them. The daemon decides when
// to warn (and holds the warning through short dips); this only polls it on
// the machine the user is at and renders what it says. Dismissing hides the
// card until the warning clears and comes back.
import { useEffect, useState } from 'react'
import type { MachineMemory } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { EASE } from '../motion/kit.tsx'
import { Presence } from '../motion/Presence.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { localClient, selectThread, useApp } from '../state.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { useEnvironment } from './environment.ts'
import { contributorRows, MEMORY_WARNING_TITLE, memoryBannerSpoken, warningSummary } from './memoryPressure.ts'
import type { PaintTransformProps } from '@gpuix/native/host'

const POLL_MS = 15_000

const ENTER = (): PaintTransformProps | undefined => {
  if (!PATCHED_NATIVE) return undefined
  const ease = [...EASE.out] as [number, number, number, number]
  if (REDUCED_MOTION) return { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: 0.2, ease } }
  return { initial: { opacity: 0, translateY: -4 }, animate: { opacity: 1, translateY: 0 }, transition: { duration: 0.2, ease } }
}
const EXIT = { to: { opacity: 0, translateY: -4 }, duration: 0.12, ease: EASE.out } as const

/** Mount once inside the content card, under the connection banner's place. */
export function MemoryBanner() {
  const { local } = useEnvironment()
  const status = useApp((s) => s.status)
  const t = useTheme()
  const g = useGlass()
  const [memory, setMemory] = useState<MachineMemory>()
  const [dismissed, setDismissed] = useState(false)
  const [hadWarning, setHadWarning] = useState(false)
  // Only macOS reports the pressure this warns on, and only for local agents.
  const active = local && status === 'open' && process.platform === 'darwin'
  useEffect(() => {
    if (!active) {
      setMemory(undefined)
      return
    }
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function read() {
      try {
        const load = await localClient()?.call('machines.load', {})
        if (disposed) return
        setMemory(load?.memory ?? undefined)
      } catch {
        // An older daemon, or a lost connection the other banner reports.
        if (!disposed) setMemory(undefined)
      }
      if (!disposed) timer = setTimeout(read, POLL_MS)
    }
    void read()
    return () => { disposed = true; clearTimeout(timer) }
  }, [active])
  const summary = warningSummary(memory)
  if (summary && !hadWarning) setHadWarning(true)
  // A dismissed card stays gone until a measured clear, then re-arms. An
  // unknown poll is not a clear, so it cannot undo a dismissal.
  if (memory && !memory.warning && hadWarning) setHadWarning(false)
  if (memory && !memory.warning && dismissed) setDismissed(false)
  const show = !!summary && !dismissed
  const occludeRef = useWebOcclusionRef(10, show)
  const rows = memory ? contributorRows(memory, 3) : []
  return (
    <div
      testId="memory-banner"
      style={{ position: 'absolute', top: 56, left: 12, right: 12, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}
    >
      <div testId="memory-banner-announcer" role="status" aria-live="polite" aria-label={memoryBannerSpoken(memory, dismissed, hadWarning)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Presence show={show} enter={ENTER()} exit={EXIT} style={{ flexDirection: 'row' }}>
        <div
          ref={occludeRef}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            width: 420,
            maxWidth: '100%',
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 10,
            paddingBottom: 10,
            position: 'relative',
            borderRadius: 10,
            borderWidth: 1,
            borderColor: g.on ? g.frostRim : t.border,
            backgroundColor: frostFill(g, 'menus', t.popover, 'frostMenu'),
            pointerEvents: 'auto',
            ...(g.on ? {} : { boxShadow: { offsetX: 0, offsetY: 20, blurRadius: 25, spreadRadius: -5, color: 'rgba(0, 0, 0, 0.1)' } }),
          }}
          backdrop={frostBackdrop(g, 'menus', 10)}
        >
          <GlassEdge radius={10} color={g.frostHighlight} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: t.warning }} />
            <Label color={t.text} size={13} weight={600} lineHeight={18} style={{ flexGrow: 1, minWidth: 0 }}>
              {MEMORY_WARNING_TITLE}
            </Label>
            <Button testId="memory-banner-dismiss" size="sm" variant="ghost" label="Dismiss memory warning" onClick={() => setDismissed(true)}>Dismiss</Button>
          </div>
          <Label color={t.textSecondary} size={12} lineHeight={17}>{summary}</Label>
          {rows.map((row, index) => (
            <div key={`${row.label}:${index}`} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Label color={t.text} size={12} lineHeight={17} truncate style={{ flexGrow: 1, minWidth: 0 }}>{row.label}</Label>
              <Label color={t.textSecondary} size={12} lineHeight={17} style={{ flexShrink: 0 }}>{row.detail}</Label>
              {row.threadId && (
                <Button testId={`memory-banner-open-${index}`} size="sm" variant="ghost" label={`Open ${row.label}`} onClick={() => void selectThread(row.threadId!)}>
                  Open
                </Button>
              )}
            </div>
          ))}
        </div>
      </Presence>
    </div>
  )
}

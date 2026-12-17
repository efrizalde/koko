// The request stack owns the running rows. A normal thread exposes its toggle in
// the footer. A blocking card or read-only view keeps the toggle in the stack.
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { traySummary, type TrayCounts } from '../../../../packages/koko-client/src/composerTray.ts'
import { Icon } from '../icons.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Tip } from '../nav/overlay.tsx'
import { T } from '../transcript/glyphs.ts'
import { G } from './glyphs.ts'
import { useFooterFit } from './footerWidth.tsx'

const Publish = createContext<((value: ReactNode) => void) | null>(null)
const Slot = createContext<ReactNode>(null)

export function ActivityScope({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [content, setContent] = useState<ReactNode>(null)
  return <Publish value={enabled ? setContent : null}><Slot value={enabled ? content : null}>{children}</Slot></Publish>
}

export function FooterActivity() {
  return useContext(Slot)
}

export function useActivitySlot(content: ReactNode) {
  const publish = useContext(Publish)
  useLayoutEffect(() => {
    if (!publish) return
    publish(content)
    return () => publish(null)
  }, [publish, content])
  return !!publish
}

const queueIcon = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 3h12M2 8h10M2 13h6"/></svg>'
export function ActivityToggle({ counts, open, toggle }: { counts: TrayCounts; open: boolean; toggle: (keyboard: boolean) => void }) {
  const t = useTheme()
  const fit = useFooterFit()
  const segments = traySummary(counts)
  const label = segments.map(s => s.text).join(', ')
  const agents = counts.subagents
  const icons = [
    [G.terminal, counts.tasks], [T.robot, agents.working + agents.stopped + agents.failed + agents.done],
    [G.message, counts.helpers.total], [queueIcon, counts.queued],
  ] as const
  const visible = icons.filter(([, count]) => count > 0)
  return <Tip label={label + ' · Enter'}>
    <div testId="composer-tray-toggle" role="button" tabIndex={0} aria-expanded={open} aria-label={label}
      onClick={() => toggle(false)} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); toggle(true) } }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, height: 26, paddingLeft: 6, paddingRight: 6, borderRadius: 6, backgroundColor: open ? t.hover : undefined, hover: { backgroundColor: t.hover }, cursor: 'pointer' }}>
      {(fit.labels ? visible : visible.slice(0, 1)).map(([icon, count]) =>
        <div key={icon} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Icon source={icon} size={14} color={agents.failed && icon === T.robot ? t.red : t.textSecondary} />
          <Label color={t.text} size={12}>{String(fit.labels ? count : visible.reduce((n, [, v]) => n + v, 0))}</Label>
        </div>)}
    </div>
  </Tip>
}

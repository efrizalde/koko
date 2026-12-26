// The hold-to-preview list for the recent-thread switcher (#553,
// `threadSwitcher.ts`): centred over the workspace on the popover surface,
// most-recent first, the highlighted row ringed in the focus colour over
// the sidebar's active accent (kit/highlightRing.ts), so it cannot be
// mistaken for the current thread's background.
// Each row carries the thread's live status word (the sidebar's wording),
// its project and its machine. It takes no focus: the hold modifier is the
// keyboard's, and releasing it commits. The pointer can still highlight a
// row, and a click opens it, for the reader who lets go of the chord first
// on a platform where the release was missed.
import { useWindowSize } from '@gpuix/react'
import { isFreeChatProject } from '../../../../packages/koko-client/src/types.ts'
import { popoverStyle } from '../composer/Menu.tsx'
import { useMachines } from '../machines/index.ts'
import { ownProjectId, useApp } from '../state.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { useThreadPalAvatar } from '../pals/threadAvatar.tsx'
import { rowHighlightStyle } from '../kit/highlightRing.ts'
import { recentThreadStatus } from './recentThreads.ts'
import { useNav } from './store.ts'
import { switcherSpoken } from './switcherSpoken.ts'
import { commitSwitcherAt, highlightSwitcher, resolveRecentThread, useSwitcherSession } from './threadSwitcher.ts'

export function ThreadSwitcher() {
  const session = useSwitcherSession()
  const palAvatar = useThreadPalAvatar()
  const t = useTheme()
  const { width, height } = useWindowSize()
  const projects = useApp((s) => s.projects)
  // Live status: re-render as threads, activity and pending requests move under the preview.
  useApp((s) => s.threads)
  const activity = useNav((s) => s.activity)
  const pending = useNav((s) => s.pending)
  const machines = useMachines()
  if (!session?.shown) return null
  const rows = session.entries.flatMap((entry, index) => {
    const thread = resolveRecentThread(entry)
    if (!thread || thread.status === 'archived') return []
    const projectId = ownProjectId(thread)
    const project = isFreeChatProject(projectId)
      ? 'Free chat'
      : projects.find((p) => p.id === projectId && ((p as { machineId?: string }).machineId ?? '') === (entry.machineId ?? ''))?.name
        ?? projects.find((p) => p.id === projectId)?.name
        ?? 'Project'
    const machine = machines.find((row) => row.machineId === entry.machineId)?.name
      ?? (entry.machineId ? undefined : machines.find((row) => row.isLocal)?.name)
    const status = recentThreadStatus(thread, activity[thread.id], pending[thread.id])
    return [{ entry, index, thread, meta: [status, project, machine].filter(Boolean).join(' · ') }]
  })
  if (!rows.length) return null
  const highlighted = rows.some((row) => row.index === session.index) ? session.index : rows[0]!.index
  const cardWidth = Math.min(440, width - 32)
  // The preview takes no focus, so the highlight moving is silent without
  // this: the announcer names the highlighted row and its place, and each
  // step changes the label. It sits outside the listbox so the list keeps
  // only its options.
  const at = rows.findIndex((row) => row.index === highlighted)
  const spoken = switcherSpoken({
    position: at + 1,
    total: rows.length,
    title: rows[at]?.thread.title || 'Untitled',
    meta: rows[at]?.meta ?? '',
    current: highlighted === 0 && session.hasCurrent,
  })
  return (
    <anchored position={{ x: Math.round((width - cardWidth) / 2), y: Math.round(height / 2) }} anchor="leftCenter" fit="snap" snapMargin={16} deferred priority={8} backdrop={{ blur: 0 }} style={{ borderRadius: 16 }}>
      <div style={{ position: 'relative', width: cardWidth }}>
      <div testId="thread-switcher-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div
        testId="thread-switcher"
        role="listbox"
        aria-label="Recent threads"
        style={{ ...popoverStyle(t), display: 'flex', flexDirection: 'column', width: cardWidth, padding: 6, borderRadius: 16 }}
      >
        {rows.map(({ entry, index, thread, meta }) => {
          const active = index === highlighted
          return (
            <div
              key={`${entry.machineId ?? ''}:${entry.id}`}
              testId={`thread-switcher-${thread.id}`}
              role="option"
              aria-selected={active}
              aria-label={`${thread.title || 'Untitled'}, ${meta}`}
              onMouseEnter={() => highlightSwitcher(index)}
              onClick={() => commitSwitcherAt(index)}
              style={{
                display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 10, paddingRight: 10,
                paddingTop: 7, paddingBottom: 7, borderRadius: 10, cursor: 'pointer',
                ...rowHighlightStyle(t, { highlighted: active, current: index === 0 && session.hasCurrent }),
              }}
            >
              {palAvatar(thread.id) ?? <ProviderMark kind={thread.provider.kind} size={14} />}
              <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
                <Label color={t.text} size={13} lineHeight={18} weight={active ? 600 : 500} truncate>{thread.title || 'Untitled'}</Label>
                <Label color={t.textSecondary} size={12} lineHeight={16} truncate>{meta}</Label>
              </div>
              {index === 0 && session.hasCurrent && (
                <Label color={t.textSecondary} size={11} lineHeight={16}>Current</Label>
              )}
            </div>
          )
        })}
      </div>
      </div>
    </anchored>
  )
}

// Preview console panel (#217): a quiet strip under the preview chrome, the
// find bar's anatomy. Entries are page output, rendered as text only. File
// previews report every level through the injected bridge; server previews
// report errors only, and the empty state says so plainly instead of
// showing an empty list that looks like silence.
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { N } from '../nav/glyphs.ts'
import { FONT_MONO } from '../theme.ts'
import { copyText } from '../transcript/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { consoleText, consoleTime, emptyConsole, filterConsole, type ConsoleFilter } from './console.ts'
import { consoleSpoken } from './consoleSpoken.ts'
import { setPreview, usePreview } from './store.ts'

const FILTERS: { value: ConsoleFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'log', label: 'Log' },
  { value: 'warn', label: 'Warn' },
  { value: 'error', label: 'Error' },
]

export function PreviewConsolePanel({ threadId }: { threadId: string }) {
  const t = useTheme(), s = usePreview(threadId)
  if (!s.consoleOpen) return null
  const entry = s.entries[s.index]
  const buffer = s.console ?? emptyConsole
  const filter = s.consoleFilter ?? 'all'
  const shown = filterConsole(buffer.entries, filter)
  const captured = entry?.kind === 'file' || entry?.kind === 'server'
  const levelColor = (level: string) => level === 'error' ? t.red : level === 'warn' ? t.warning : t.textSecondary
  const emptyText = !captured
    ? 'Console output is not available for this page.'
    : buffer.entries.length ? 'Nothing at this level.' : entry?.kind === 'server' ? 'No errors yet. Server pages show errors here, not console logs.' : 'Nothing logged yet.'
  const spoken = consoleSpoken({ filter, count: shown.length, dropped: buffer.dropped, emptyText })
  return <div testId="preview-console" style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, position: 'relative', borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
    <div testId="preview-console-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, height: 36, paddingLeft: 8, paddingRight: 6 }}>
      <Label color={t.text} size={12} weight={500} style={{ paddingRight: 4 }}>Console</Label>
      {FILTERS.map(item => <PickerChip key={item.value} size="sm" square chevron={false} selected={filter === item.value} testId={`preview-console-filter-${item.value}`} onClick={() => setPreview(threadId, { consoleFilter: item.value })}>{item.label}</PickerChip>)}
      <div style={{ flexGrow: 1 }} />
      <Button variant="ghost" size="sm" testId="preview-console-copy" disabled={!shown.length} onClick={() => copyText(consoleText(shown, buffer.dropped))}>Copy</Button>
      <Button variant="ghost" size="sm" testId="preview-console-clear" disabled={!buffer.entries.length} onClick={() => setPreview(threadId, { console: emptyConsole })}>Clear</Button>
      <IconButton testId="preview-console-close" icon={N.x} motion="closeFind" size="sm" label="Close console" onClick={() => setPreview(threadId, { consoleOpen: false })} />
    </div>
    <div testId="preview-console-list" style={{ display: 'flex', flexDirection: 'column', maxHeight: 180, overflowY: 'scroll', paddingLeft: 12, paddingRight: 12, paddingBottom: 8 }}>
      {!captured || !shown.length
        ? <Label color={t.textSecondary} size={12} lineHeight={18}>{emptyText}</Label>
          : <>
            {buffer.dropped > 0 && <Label color={t.textSecondary} size={11} lineHeight={16}>{`${buffer.dropped} earlier ${buffer.dropped === 1 ? 'entry' : 'entries'} dropped`}</Label>}
            {shown.map((item, index) => <div key={index} testId={`preview-console-entry-${index}`} style={{ display: 'flex', gap: 8, paddingTop: 2, paddingBottom: 2 }}>
              <Label color={t.textSecondary} size={11} lineHeight={16} style={{ fontFamily: FONT_MONO, flexShrink: 0 }}>{consoleTime(item.receivedAt)}</Label>
              <Label color={levelColor(item.level)} size={11} lineHeight={16} weight={500} style={{ flexShrink: 0, minWidth: 34 }}>{item.level}</Label>
              <Label color={t.text} size={12} lineHeight={16} style={{ fontFamily: FONT_MONO, whiteSpace: 'normal', flexGrow: 1, minWidth: 0 }}>{item.at ? `${item.message} (${item.at})` : item.message}</Label>
            </div>)}
          </>}
    </div>
  </div>
}

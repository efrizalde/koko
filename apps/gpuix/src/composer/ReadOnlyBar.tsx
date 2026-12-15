// The strip that takes the composer's place on a thread the daemon marks read-only (`read_only`)
// without a more specific bar (archived, moved, inbound and subagent threads have their own): the
// conversation stays readable, and no send is accepted only to fail. The marking is a durable
// property of the thread, never a transient load failure.
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { muted } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'

export function ReadOnlyBar() {
  const t = useTheme()
  return (
    <div testId="read-only-bar" style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
      <Icon source={N.eye} size={14} color={muted(t)} />
      <Label color={t.text} size={13}>This thread is read-only. It can no longer be continued.</Label>
    </div>
  )
}

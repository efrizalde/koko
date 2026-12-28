// The strip that takes the composer's place on a thread the daemon marks read-only (`read_only`)
// without a more specific bar (archived, moved, inbound and subagent threads have their own): the
// conversation stays readable, and no send is accepted only to fail. The marking is a durable
// property of the thread, never a transient load failure.
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { muted } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { lockedBarKey, READ_ONLY_BAR_LINE } from './lockedBarSpoken.ts'
import { useLockedBarSpoken } from './useLockedBarSpoken.ts'

export function ReadOnlyBar({ thread, machineId }: { thread: Thread; machineId?: string }) {
  const t = useTheme()
  const spoken = useLockedBarSpoken(lockedBarKey('read-only', thread.id, machineId), READ_ONLY_BAR_LINE)
  return (
    <div testId="read-only-bar" style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
      <div role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Icon source={N.eye} size={14} color={muted(t)} />
      <Label color={t.text} size={13}>{READ_ONLY_BAR_LINE}</Label>
    </div>
  )
}

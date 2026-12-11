// The strip that takes the composer's place on an inbound record thread: this thread only records tool calls
// another machine made here, so there is no agent to message. The button opens the thread that called.
import { inboundBanner } from '../../../../packages/koko-client/src/continueOn.ts'
import { parseThreadLink } from '../../../../packages/koko-client/src/forkMachine.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { openThread } from '../nav/history.ts'
import { N } from '../nav/glyphs.ts'
import { machineNameOf } from '../problems/describe.ts'
import { muted } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'

export function InboundBar({ thread }: { thread: Thread }) {
  const t = useTheme()
  const banner = inboundBanner(thread, machineNameOf(thread.inbound?.machine_id))
  if (!banner) return null
  const target = parseThreadLink(banner.open.href)
  return (
    <div testId="inbound-bar" style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
      <Icon source={N.laptop} size={14} color={muted(t)} />
      <Label color={t.text} size={13} truncate>{banner.text}</Label>
      <div style={{ flexGrow: 1 }} />
      {target && <Button size="sm" testId="inbound-open-caller" onClick={() => openThread(target.threadId, target.machineId)}>{banner.open.label}</Button>}
    </div>
  )
}

import { Skeleton } from '../kit/Skeleton.tsx'
import { Spinner } from '../kit/Spinner.tsx'

const LINES = [86, 96, 58, 78, 90, 40] as const

/** A thread with nothing to draw yet: the ring over the shape of a prompt and its answer, like the phone's `ConversationSkeleton`. */
export function ConversationLoading() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 750, paddingLeft: 24, paddingRight: 24, paddingTop: 24 }}>
      <Spinner size={26} label="Loading conversation" style={{ alignSelf: 'center' }} />
      <Skeleton width="52%" height={54} radius={20} style={{ alignSelf: 'flex-end' }} />
      {LINES.map((width, i) => <Skeleton key={width} width={`${width}%`} height={13} style={{ marginTop: i % 3 === 0 ? 18 : 0 }} />)}
    </div>
  )
}

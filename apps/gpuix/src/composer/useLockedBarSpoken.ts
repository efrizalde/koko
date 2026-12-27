// The spoken label for one locked composer bar (`lockedBarSpoken.ts`):
// empty until this bar claims the line and the fill lands, empty in every
// other pane showing the same thread. Switching this bar to another
// thread consumes the delivered label, so switching back stays silent.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { claimLockedBar, deliverLockedBar, lockedBarEntries, lockedBarLabelFor, releaseLockedBar, subscribeLockedBar, type LockedBarLabel } from './lockedBarSpoken.ts'

export function useLockedBarSpoken(key: string, line: string): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeLockedBar, lockedBarEntries, lockedBarEntries)
  const [label, setLabel] = useState<LockedBarLabel | null>(null)
  const shownKey = useRef(key)
  useEffect(() => {
    if (shownKey.current !== key) {
      releaseLockedBar(shownKey.current, instance)
      shownKey.current = key
    }
    if (!line) {
      setLabel(null)
      return
    }
    const claim = claimLockedBar(key, line, instance)
    if (claim === 'other') {
      setLabel(null)
      return
    }
    if (claim === 'delivered') return
    const timer = setTimeout(() => {
      setLabel({ key, line })
      deliverLockedBar(key, line, instance)
    }, 50)
    return () => clearTimeout(timer)
  }, [key, line, instance, snapshot])
  useEffect(() => () => releaseLockedBar(shownKey.current, instance), [instance])
  const current = lockedBarLabelFor(label, key)
  if (current !== label) setLabel(current)
  return current?.line ?? ''
}

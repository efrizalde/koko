// The spoken label for one locked composer bar (`lockedBarSpoken.ts`):
// empty until this bar claims the line and the fill lands, empty in every
// other pane showing the same thread. The label is keyed to the thread it
// was delivered for, so switching away and back cannot re-announce it.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { claimLockedBar, deliverLockedBar, lockedBarEntries, releaseLockedBar, subscribeLockedBar } from './lockedBarSpoken.ts'

export function useLockedBarSpoken(key: string, line: string): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeLockedBar, lockedBarEntries, lockedBarEntries)
  const [label, setLabel] = useState<{ key: string; line: string } | null>(null)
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
  return label?.key === key ? label.line : ''
}

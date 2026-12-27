// Shell live region for preview recording results. It stays mounted when a
// recording strip unmounts, so a claimed line cannot be lost in the clear
// before it is set. Each queued line is held briefly before the next one
// clears it, so rapid transitions and repeated identical lines each get a
// live-region change.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { currentRecordAnnouncement, finishRecordAnnouncement, subscribeRecordAnnouncements } from './recordSpoken.ts'

export function RecordAnnouncer() {
  const announcement = useSyncExternalStore(subscribeRecordAnnouncements, currentRecordAnnouncement, currentRecordAnnouncement)
  const [spoken, setSpoken] = useState('')
  useEffect(() => {
    if (!announcement) {
      setSpoken('')
      return
    }
    setSpoken('')
    const deliver = setTimeout(() => setSpoken(announcement.line), 50)
    const finish = setTimeout(() => finishRecordAnnouncement(announcement.id), 550)
    return () => {
      clearTimeout(deliver)
      clearTimeout(finish)
    }
  }, [announcement])
  return <div testId="preview-record-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

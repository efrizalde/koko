// The live region for spoken turn status (`turnAnnounce.ts`). Zero-size and
// transparent; it takes no room and never moves focus.
import { useTurnAnnouncement } from './turnAnnounce.ts'

export function TurnAnnouncer() {
  const message = useTurnAnnouncement()
  return <div testId="turn-announcer" role="status" aria-live="polite" aria-label={message} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

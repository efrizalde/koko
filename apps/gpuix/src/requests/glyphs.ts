// Glyphs of the summoned request cards (sign-in, password prompt, macOS permission, deadline), at the kit stroke.
import { glyph } from '../icons.tsx'
import { T } from '../transcript/glyphs.ts'

/** A filled triangle (Vercel's mark), tinted like the other marks. */
const TRIANGLE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#000" d="M12 3 22.5 21h-21z"/></svg>'

export const RG = {
  lock: glyph('lock-keyhole'),
  key: glyph('key-01'),
  shield: glyph('shield-01'),
  clock: glyph('clock-01'),
  pause: glyph('pause'),
  checkCircle: glyph('badge-check'),
  cross: T.close,
} as const

/** The tile mark of a sign-in card by CLI; unknown CLIs get the terminal glyph. */
export function serviceMark(cli: string): string {
  switch (cli) {
    case 'gh': return T.github
    case 'vercel': return TRIANGLE
    case 'supabase': return glyph('flash')
    default: return T.terminal
  }
}

/** The pane's glyph: the permission card's tile (the daemon sends no app icon) and the well's pane label. */
export function paneGlyph(pane: string): string {
  switch (pane) {
    case 'camera': return glyph('camera-01')
    case 'microphone': return glyph('mic-01')
    case 'screen_recording': return glyph('computer-video')
    case 'accessibility': return glyph('cursor-01')
    case 'local_network': return glyph('wifi-01')
    case 'full_disk_access': return glyph('hard-drive')
    case 'notifications': return glyph('notification-01')
    case 'location': return glyph('location-01')
    default: return glyph('computer')
  }
}

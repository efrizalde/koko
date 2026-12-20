// A Pal's picture: an emoji on a quiet disc, an uploaded image, or a bundled preset portrait (Riri), else its initial.
// Optionally framed by a subtle state ring matching the Pal's live state (idle / working / paused / waiting / error).
import { fileURLToPath } from 'node:url'
import type { Pal, PalAvatar as Avatar } from '../../../../packages/koko-client/src/types.ts'
import { palHue, palInitial, type PalMark } from '../../../../packages/koko-client/src/pals.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { usePalAvatarFile } from './store.ts'

export const RIRI_PORTRAIT = fileURLToPath(new URL('../assets/pals/riri.webp', import.meta.url))

function presetPortrait(avatar: Avatar | null): string | null {
  if (avatar?.kind === 'preset' && avatar.id === 'riri') return RIRI_PORTRAIT
  return null
}

export type PalRingState = PalMark | 'idle'

/** Colour token for a Pal's state ring and status indicator. */
export function palStateColor(t: ReturnType<typeof useTheme>, state: PalRingState): string {
  const dark = t.variant === 'dark'
  if (state === 'working') return t.link
  if (state === 'waiting') return dark ? '#e6b86a' : '#c97b00'
  if (state === 'error') return t.red
  if (state === 'unread') return t.link
  if (state === 'paused') return ink(t, dark ? 0.34 : 0.3)
  return ink(t, dark ? 0.14 : 0.12)
}

/** The avatar from its parts; `image` is the picture file for an uploaded avatar (or a fresh upload not saved yet). */
export function PalAvatarView({ avatar, name, seed, hue, image, size = 20, ring, testId }: {
  avatar: Avatar | null
  name: string
  /** Keeps the fallback hue stable (the Pal's id, or a preset's). */
  seed: string
  hue?: number | null
  image?: string | null
  size?: number
  /** Optional subtle state ring rendered around the avatar. */
  ring?: PalRingState
  testId?: string
}) {
  const t = useTheme()
  const round = { width: size, height: size, borderRadius: size / 2, flexShrink: 0 }
  const src = avatar?.kind === 'image' && image ? image : presetPortrait(avatar)
  const core = src ? (
    <img
      testId={ring ? undefined : testId}
      src={src}
      alt=""
      objectFit="cover"
      style={{
        ...round,
        borderWidth: 1,
        borderColor: t.variant === 'dark' ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.08)',
        pointerEvents: 'none',
      }}
    />
  ) : avatar?.kind === 'emoji' ? (
    <div
      testId={ring ? undefined : testId}
      aria-label={name}
      style={{
        ...round,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: ink(t, 0.065),
        borderWidth: 1,
        borderColor: ink(t, 0.06),
      }}
    >
      <Label color={t.text} size={Math.max(9, Math.round(size * 0.58))} lineHeight={size} style={{ pointerEvents: 'none' }}>{avatar.emoji}</Label>
    </div>
  ) : (
    <div
      testId={ring ? undefined : testId}
      aria-label={name}
      style={{
        ...round,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: `oklch(0.62 0.12 ${palHue(seed, hue)})`,
      }}
    >
      <Label color="#ffffff" size={Math.max(8, Math.round(size * 0.48))} lineHeight={size} weight={600} style={{ pointerEvents: 'none' }}>{palInitial(name)}</Label>
    </div>
  )
  if (!ring) return core
  const active = ring !== 'idle'
  const pad = size >= 56 ? 3 : size >= 28 ? 2 : 1.5
  const stroke = size >= 56 ? (active ? 2.5 : 1.5) : size >= 28 ? (active ? 2 : 1) : 1.5
  const outer = size + (pad + stroke) * 2
  return (
    <div
      testId={testId}
      style={{
        width: outer,
        height: outer,
        borderRadius: outer / 2,
        padding: pad,
        borderWidth: stroke,
        borderColor: palStateColor(t, ring),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      {core}
    </div>
  )
}

/** A listed Pal's avatar; an uploaded picture is read once per revision, with Riri's bundled portrait as instant fallback. */
export function PalAvatar({ pal, size = 20, ring, testId }: { pal: Pal; size?: number; ring?: PalRingState; testId?: string }) {
  const image = usePalAvatarFile(pal)
  const fallback = pal.built_in && (pal.profile.avatar.kind === 'image' || pal.profile.avatar.kind === 'preset') ? RIRI_PORTRAIT : null
  return (
    <PalAvatarView
      avatar={pal.profile.avatar}
      name={pal.profile.name}
      seed={pal.id}
      hue={pal.profile.hue}
      image={image ?? fallback}
      size={size}
      ring={ring}
      testId={testId}
    />
  )
}

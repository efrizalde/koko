// A Pal's picture: an emoji on a quiet disc, an uploaded image, or a preset drawn as its initial on the Pal's hue.
import type { Pal, PalAvatar as Avatar } from '../../../../packages/koko-client/src/types.ts'
import { palHue, palInitial } from '../../../../packages/koko-client/src/pals.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { usePalAvatarFile } from './store.ts'

/** The avatar from its parts; `image` is the picture file for an uploaded avatar (or a fresh upload not saved yet). */
export function PalAvatarView({ avatar, name, seed, hue, image, size = 20, testId }: {
  avatar: Avatar | null
  name: string
  /** Keeps the fallback hue stable (the Pal's id, or a preset's). */
  seed: string
  hue?: number | null
  image?: string | null
  size?: number
  testId?: string
}) {
  const t = useTheme()
  const round = { width: size, height: size, borderRadius: size / 2, flexShrink: 0 }
  if (avatar?.kind === 'image' && image) {
    const ring = t.variant === 'dark' ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.1)'
    return <img testId={testId} src={image} alt="" objectFit="cover" style={{ ...round, borderWidth: 1, borderColor: ring, pointerEvents: 'none' }} />
  }
  if (avatar?.kind === 'emoji') {
    return (
      <div testId={testId} aria-label={name} style={{ ...round, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: ink(t, 0.06) }}>
        <Label color={t.text} size={Math.max(9, Math.round(size * 0.62))} lineHeight={size} style={{ pointerEvents: 'none' }}>{avatar.emoji}</Label>
      </div>
    )
  }
  return (
    <div testId={testId} aria-label={name} style={{ ...round, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: `oklch(0.62 0.12 ${palHue(seed, hue)})` }}>
      <Label color="#ffffff" size={Math.max(8, Math.round(size * 0.5))} lineHeight={size} weight={600} style={{ pointerEvents: 'none' }}>{palInitial(name)}</Label>
    </div>
  )
}

/** A listed Pal's avatar; an uploaded picture is read once per revision. */
export function PalAvatar({ pal, size = 20, testId }: { pal: Pal; size?: number; testId?: string }) {
  const image = usePalAvatarFile(pal)
  return <PalAvatarView avatar={pal.profile.avatar} name={pal.profile.name} seed={pal.id} hue={pal.profile.hue} image={image} size={size} testId={testId} />
}

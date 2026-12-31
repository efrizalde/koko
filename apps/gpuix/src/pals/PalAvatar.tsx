// A Pal's picture: an emoji on a quiet disc, an uploaded image, or a bundled preset portrait (Riri, Reviewer, Researcher,
// Writing partner, Planner), else its initial. Optionally framed by a subtle state ring matching the Pal's live state.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Pal, PalAvatar as Avatar } from '../../../../packages/koko-client/src/types.ts'
import { palHue, palInitial, type PalMark } from '../../../../packages/koko-client/src/pals.ts'
import { NATIVE_PAINT_ANIMATIONS, useLoaderTime } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { ink, Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { usePalAvatarFile } from './store.ts'

export const RIRI_PORTRAIT = fileURLToPath(new URL('../assets/pals/riri.webp', import.meta.url))

export const PRESET_PORTRAITS: Readonly<Record<string, { path: string; mime: string }>> = {
  riri: { path: RIRI_PORTRAIT, mime: 'image/webp' },
  reviewer: { path: fileURLToPath(new URL('../assets/pals/reviewer.jpg', import.meta.url)), mime: 'image/jpeg' },
  researcher: { path: fileURLToPath(new URL('../assets/pals/researcher.jpg', import.meta.url)), mime: 'image/jpeg' },
  writer: { path: fileURLToPath(new URL('../assets/pals/writer.jpg', import.meta.url)), mime: 'image/jpeg' },
  planner: { path: fileURLToPath(new URL('../assets/pals/planner.jpg', import.meta.url)), mime: 'image/jpeg' },
}

export function presetPortraitPath(avatar: Avatar | null, presetId?: string | null): string | null {
  if (avatar?.kind === 'preset' && PRESET_PORTRAITS[avatar.id]) return PRESET_PORTRAITS[avatar.id]!.path
  if (presetId && PRESET_PORTRAITS[presetId]) return PRESET_PORTRAITS[presetId]!.path
  return null
}

/** Read a bundled preset portrait so creating a Pal from that preset uploads its portrait as its saved avatar. */
export async function readPresetPortrait(presetId: string | null | undefined): Promise<{ mime: string; data_base64: string } | null> {
  if (!presetId) return null
  const entry = PRESET_PORTRAITS[presetId]
  if (!entry) return null
  try {
    const bytes = await readFile(entry.path)
    return { mime: entry.mime, data_base64: Buffer.from(bytes).toString('base64') }
  } catch {
    return null
  }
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
export function PalAvatarView({ avatar, name, seed, hue, image, presetId, size = 20, radius, ring, testId }: {
  avatar: Avatar | null
  name: string
  /** Keeps the fallback hue stable (the Pal's id, or a preset's). */
  seed: string
  hue?: number | null
  image?: string | null
  /** Optional preset id so bundled starter portraits render for emoji-backed presets before creation. */
  presetId?: string | null
  size?: number
  /** Corner radius; defaults to a full circle (`size / 2`). */
  radius?: number
  /** Optional subtle state ring rendered around the avatar. */
  ring?: PalRingState
  testId?: string
}) {
  const t = useTheme()
  const corner = radius ?? size / 2
  const round = { width: size, height: size, borderRadius: corner, flexShrink: 0 }
  const src = avatar?.kind === 'image' && image ? image : presetPortraitPath(avatar, presetId)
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
  const outerRadius = radius !== undefined ? corner + pad + stroke : outer / 2
  return (
    <div
      testId={testId}
      style={{
        width: outer,
        height: outer,
        borderRadius: outerRadius,
        padding: pad,
        borderWidth: stroke,
        position: 'relative',
        borderColor: ring === 'working' ? 'transparent' : palStateColor(t, ring),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      {ring === 'working' && <WorkingRing size={outer} radius={outerRadius} color={palStateColor(t, ring)} stroke={stroke} />}
      {core}
    </div>
  )
}

function WorkingRing({ size, radius, color, stroke }: { size: number; radius: number; color: string; stroke: number }) {
  const loop = useLoopRunning(!REDUCED_MOTION)
  const time = useLoaderTime(!NATIVE_PAINT_ANIMATIONS && loop.running)
  const opacity = !NATIVE_PAINT_ANIMATIONS && loop.running ? 0.73 + 0.27 * Math.cos(time * Math.PI / 1100) : 1
  const center = size / 2
  const path = radius === center
    ? `<circle cx="${center}" cy="${center}" r="${center - stroke / 2}"/>`
    : `<rect x="${stroke / 2}" y="${stroke / 2}" width="${size - stroke}" height="${size - stroke}" rx="${radius - stroke / 2}"/>`
  const source = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" fill="none" stroke="currentColor" stroke-width="${stroke}">${path}</svg>`
  return <div ref={loop.ref} style={{ position: 'absolute', left: -stroke, top: -stroke, width: size, height: size, pointerEvents: 'none' }}>
    <svg source={source} {...(NATIVE_PAINT_ANIMATIONS && loop.running ? { paintAnimation: { kind: 'breathe', cycleMs: 2200 } } : {})} style={{ width: size, height: size, color, opacity }} />
  </div>
}

/** A listed Pal's avatar; an uploaded picture is read once per revision, with Riri's bundled portrait as instant fallback. */
export function PalAvatar({ pal, machineId, size = 20, radius, ring, testId }: { pal: Pal; /** The other computer this Pal lives on. */ machineId?: string; size?: number; radius?: number; ring?: PalRingState; testId?: string }) {
  const image = usePalAvatarFile(pal, machineId)
  const fallback = pal.built_in && (pal.profile.avatar.kind === 'image' || pal.profile.avatar.kind === 'preset') ? RIRI_PORTRAIT : null
  return (
    <PalAvatarView
      avatar={pal.profile.avatar}
      name={pal.profile.name}
      seed={pal.id}
      hue={pal.profile.hue}
      image={image ?? fallback}
      size={size}
      radius={radius}
      ring={ring}
      testId={testId}
    />
  )
}

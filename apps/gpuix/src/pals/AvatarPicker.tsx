// A Pal's avatar picker (#248 §1): a row of emoji, a field for any other emoji, and an image upload. A PNG is cropped to its
// centred square here (`squarePng.ts`); JPEG and WebP go as they are and draw cropped to the circle. Images over 5 MB are refused.
import { useRef, useState } from 'react'
import { useGpuixRequired } from '@gpuix/react'
import { PAL_AVATAR_MAX_BYTES, type PalAvatar } from '../../../../packages/koko-client/src/types.ts'
import { firstGrapheme } from '../../../../packages/koko-client/src/text.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { muted } from '../nav/overlay.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { storeImageBytes } from '../transcript/imageFiles.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { advanceAvatarPickerIdentity, avatarPickerCurrentResult, avatarPickerIdentityKey, avatarPickerSpoken, type AvatarPickerIdentity, type AvatarPickerResult } from './avatarPickerSpoken.ts'
import { PalAvatarView } from './PalAvatar.tsx'
import { squarePng } from './squarePng.ts'

export const PAL_EMOJI = ['🙂', '😺', '🦊', '🐻', '🐼', '🦉', '🐙', '🐢', '🌱', '🌻', '🌙', '⭐', '🔥', '🌊', '🍀', '🎧', '📚', '🧭', '🛠️', '🎨', '🧪', '🚀', '💡', '🤖']

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', webp: 'image/webp' }

/** An uploaded picture ready for `pals.avatar.set`, with the file that previews it. */
export interface PickedImage { mime: string; data_base64: string; preview: string }

/** A chosen file Koko can't use, with the sentence to show for it. */
export class AvatarRefusal extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(reason)
    this.reason = reason
  }
}

/** What to show when reading a picture failed: our own refusal, or a plain sentence for anything else. */
function avatarProblem(failure: unknown): string {
  return failure instanceof AvatarRefusal ? failure.reason : problemSentence(failure, { action: 'read the image' })
}

/** Read, crop and check a chosen file. Throws an `AvatarRefusal` when it can't be used. */
export async function readAvatarImage(path: string): Promise<PickedImage> {
  const mime = IMAGE_TYPES[path.split('.').pop()?.toLowerCase() ?? '']
  if (!mime) throw new AvatarRefusal('Choose a PNG, JPEG or WebP image')
  const file = Bun.file(path)
  let bytes: Uint8Array = new Uint8Array(await file.arrayBuffer())
  let type = mime
  if (mime === 'image/png') {
    const square = squarePng(bytes)
    if (square) { bytes = square; type = 'image/png' }
  }
  if (bytes.length > PAL_AVATAR_MAX_BYTES) throw new AvatarRefusal('Choose an image under 5 MB')
  const preview = await storeImageBytes(bytes, type)
  return { mime: type, data_base64: Buffer.from(bytes).toString('base64'), preview }
}

export function AvatarPicker({ avatar, name, seed, hue, image, presetId, onEmoji, onImage, testId = 'pal-avatar' }: {
  avatar: PalAvatar | null
  name: string
  seed: string
  hue?: number | null
  /** The picture file of an image avatar (saved or just picked). */
  image: string | null
  /** Optional bundled preset portrait shown until the user picks a custom emoji or image. */
  presetId?: string | null
  onEmoji: (emoji: string) => void
  onImage: (image: PickedImage) => void
  testId?: string
}) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const [custom, setCustom] = useState('')
  const [result, setResult] = useState<AvatarPickerResult>({ error: null, picked: null })
  const [busyFor, setBusyFor] = useState<string | null>(null)
  const [locked, setLocked] = useState(false)
  const inFlight = useRef(false)
  const identity = JSON.stringify([seed, avatar, presetId ?? null])
  const identityStateRef = useRef<AvatarPickerIdentity>({ value: identity, epoch: 0 })
  identityStateRef.current = advanceAvatarPickerIdentity(identityStateRef.current, identity)
  const identityKey = avatarPickerIdentityKey(identityStateRef.current)
  const identityRef = useRef(identityKey)
  identityRef.current = identityKey
  const { error, pickedName } = avatarPickerCurrentResult(result, identityKey, image)
  const busy = busyFor !== null
  const begin = () => {
    if (inFlight.current) return false
    inFlight.current = true
    setLocked(true)
    return true
  }
  const end = () => {
    inFlight.current = false
    setLocked(false)
  }
  const read = async (path: string) => {
    const startedFor = identityRef.current
    setBusyFor(startedFor); setResult({ error: null, picked: null })
    try {
      const picked = await readAvatarImage(path)
      if (identityRef.current !== startedFor) return
      onImage(picked)
      setResult({ error: null, picked: { name: path.split(/[\\/]/).pop() || 'image', preview: picked.preview } })
    } catch (failure) {
      if (identityRef.current === startedFor) setResult({ error: { message: avatarProblem(failure), identity: startedFor }, picked: null })
    } finally { setBusyFor(null) }
  }
  const choose = async () => {
    if (!begin()) return
    try {
      const paths = await renderer.promptForPaths?.({ files: true, multiple: false, prompt: 'Choose' })
      const path = paths?.[0]
      if (path) await read(path)
    } finally { end() }
  }
  const drop = async (path: string) => {
    if (!begin()) return
    try { await read(path) } finally { end() }
  }
  const pickEmoji = (emoji: string) => {
    if (inFlight.current) return
    setResult({ error: null, picked: null }); onEmoji(emoji)
  }
  const current = avatar?.kind === 'emoji' ? avatar.emoji : null
  return (
    <div testId={testId} style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
      <div role="status" aria-live="polite" aria-label={avatarPickerSpoken({ busy: busyFor === identityKey, error, pickedName })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div
        role="button"
        tabIndex={locked ? -1 : 0}
        aria-label="Upload an image"
        aria-disabled={locked || undefined}
        onClick={() => void choose()}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') void choose() }}
        onFileDrop={(e) => { const path = e.paths?.[0]; if (path) void drop(path) }}
        // Locked reads disabled, like the field and button: dimmed, no hover, default cursor. Focus stays on the
        // element that locked (tabIndex -1 only leaves the tab order), so unlock returns the keyboard where it was.
        style={{ display: 'flex', flexShrink: 0, borderRadius: 30, cursor: locked ? 'default' : 'pointer', opacity: locked ? 0.5 : 1 }}
      >
        <PalAvatarView avatar={avatar} name={name || 'Pal'} seed={seed} hue={hue} image={image} presetId={presetId} size={56} testId={`${testId}-preview`} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flexGrow: 1, minWidth: 0 }}>
        <div role="radiogroup" aria-label="Emoji" style={{ display: 'flex', flexWrap: 'wrap', gap: 2 }}>
          {PAL_EMOJI.map((emoji) => (
            <div
              key={emoji}
              testId={`${testId}-emoji-${emoji}`}
              role="radio"
              tabIndex={locked ? -1 : 0}
              aria-checked={current === emoji}
              aria-label={emoji}
              aria-disabled={locked || undefined}
              onClick={() => pickEmoji(emoji)}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') pickEmoji(emoji) }}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 7, cursor: locked ? 'default' : 'pointer', opacity: locked ? 0.5 : 1,
                backgroundColor: current === emoji ? ink(t, 0.12) : undefined, ...(locked ? {} : { hover: { backgroundColor: ink(t, 0.08) } }),
              }}
            >
              <Label color={t.text} size={17} lineHeight={20} style={{ pointerEvents: 'none' }}>{emoji}</Label>
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <TextField
            label="Another emoji"
            placeholder="Another emoji"
            value={custom}
            width={150}
            size="sm"
            disabled={locked}
            testId={`${testId}-custom`}
            onChange={(value) => {
              setCustom(value)
              const emoji = firstGrapheme(value.trim())
              if (emoji && /\p{Extended_Pictographic}/u.test(emoji)) pickEmoji(emoji)
            }}
          />
          <Button size="sm" busy={busy} busyLabel={null} disabled={locked} testId={`${testId}-upload`} onClick={() => void choose()}>{avatar?.kind === 'image' ? 'Replace image' : 'Upload image'}</Button>
        </div>
        {error
          ? <Label color={t.red} size={12}>{error}</Label>
          : <Label color={muted(t, 0.7)} size={12}>PNG, JPEG or WebP, under 5 MB. Images are cropped to a square.</Label>}
      </div>
    </div>
  )
}

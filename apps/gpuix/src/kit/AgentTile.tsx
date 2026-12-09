// An agent's logo on an app-icon tile: a rounded square (radius 26% of its size) lit from the top, with a hairline edge, the
// logo in the theme's ink at 56% of the tile. `kind` paints a built-in harness's own mark (`ProviderMark`, in its colours);
// `svg` is a registry agent's monochrome logo (`settings/acpIcons.ts`); with neither, the first letter on a hue taken from the
// name, as `Avatar` does. A logo that arrives later replaces the letter in place: the tile keeps its size, so nothing moves.
import { firstGrapheme } from '../../../../packages/koko-client/src/text.ts'
import { avatarHue } from './Avatar.tsx'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'

export function AgentTile({ name, svg, kind, size = 40, testId }: { name: string; svg?: string | null; kind?: string; size?: number; testId?: string }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const radius = Math.round(size * 0.26)
  const glyph = Math.round(size * 0.56)
  const letter = !svg && !kind
  const hue = avatarHue(name)
  const background = letter
    ? { type: 'linear-gradient' as const, angle: 180, stops: [{ color: `oklch(0.67 0.12 ${hue})`, position: 0 }, { color: `oklch(0.57 0.12 ${hue})`, position: 1 }] as [{ color: string; position: number }, { color: string; position: number }] }
    : { type: 'linear-gradient' as const, angle: 180, stops: [{ color: dark ? '#363636' : '#ffffff', position: 0 }, { color: dark ? '#262626' : '#f0f0f2', position: 1 }] as [{ color: string; position: number }, { color: string; position: number }] }
  return (
    <div
      testId={testId}
      aria-label={name}
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: radius,
        borderWidth: 1,
        borderColor: letter ? 'rgba(0, 0, 0, 0.08)' : ink(t, dark ? 0.1 : 0.09),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background,
        boxShadow: { offsetX: 0, offsetY: 1, blurRadius: 2, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.35)' : 'rgba(0, 0, 0, 0.08)' },
        pointerEvents: 'none',
      }}
    >
      {kind ? <ProviderMark kind={kind} size={glyph} />
        : svg ? <svg source={svg} style={{ width: glyph, height: glyph, flexShrink: 0, color: t.text }} />
          : <Label color="#ffffff" size={Math.round(size * 0.42)} lineHeight={size} weight={650}>{firstGrapheme(name).toUpperCase()}</Label>}
    </div>
  )
}

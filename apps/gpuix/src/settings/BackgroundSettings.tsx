// Settings › Appearance › Background: per-variant backdrop (None, Gradient,
// Image, or Tier A procedural Live effect), scope, blur, readability tint,
// saved wallpapers, and one-click theme matching.
import { useGpuix } from '@gpuix/react'
import { existsSync } from 'node:fs'
import { useEffect, useState } from 'react'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { problemSentence } from '../problems/sentence.ts'
import {
  deleteSavedBackgroundImage,
  importBackgroundImage,
  listSavedBackgroundImages,
} from '../background/assets.ts'
import { LiveCanvas } from '../background/LiveCanvas.tsx'
import {
  GRADIENT_PRESETS,
  LIVE_PRESETS,
  type BackgroundKind,
  type BackgroundScope,
  type ImageFit,
} from '../background/model.ts'
import { GradientLayer } from '../background/WindowBackground.tsx'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Slider } from '../kit/Slider.tsx'
import { Switch } from '../kit/Switch.tsx'
import { useControls } from '../kit/controls.ts'
import { useAccessibilityDisplay } from '../platform/material.ts'
import type { ThemeVariant } from '../shared/lib/kit/theme/theme.logic.ts'
import { toast } from '../shell/toasts.tsx'
import { mixHexColors, parseHex, themeSlug, wcagContrast } from '../theme/catalog.ts'
import {
  extractThemeFromGradient,
  extractThemeFromImageFile,
  extractThemeFromLivePreset,
} from '../theme/extractPalette.ts'
import {
  getResolvedBackground,
  getResolvedThemeDef,
  previewBackground,
  resetBackground,
  saveCustomTheme,
  setBackground,
  useThemeStudio,
} from '../theme/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { backgroundErrorSpoken } from './backgroundErrorSpoken.ts'
import { ColorField } from './ColorField.tsx'
import { Row, Section } from './controls.tsx'

const KIND_OPTIONS = [
  { value: 'none', label: 'None' },
  { value: 'gradient', label: 'Gradient' },
  { value: 'image', label: 'Image' },
  { value: 'live', label: 'Live' },
] as const

const SCOPE_OPTIONS = [
  { value: 'sidebar', label: 'Sidebar' },
  { value: 'window', label: 'Whole window' },
  { value: 'draft', label: 'New chat' },
] as const

const FIT_OPTIONS = [
  { value: 'cover', label: 'Cover' },
  { value: 'contain', label: 'Contain' },
  { value: 'fill', label: 'Stretch' },
] as const

function hexToRgba(hex: string, alpha: number): string {
  const [r, g, b] = parseHex(hex) ?? [0, 0, 0]
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`
}

export function BackgroundSettings() {
  const t = useTheme()
  const c = useControls()
  const { renderer } = useGpuix()
  const a11y = useAccessibilityDisplay()
  useThemeStudio()
  const [target, setTarget] = useState<ThemeVariant>(t.variant)
  useEffect(() => { setTarget(t.variant) }, [t.variant])
  const [error, setError] = useState('')
  const [savedImages, setSavedImages] = useState(() => listSavedBackgroundImages())

  const bg = getResolvedBackground(target)
  const activeTheme = getResolvedThemeDef(target)
  const presets = GRADIENT_PRESETS[target]
  const a11yBlocked = a11y.reduceTransparency || a11y.increaseContrast
  const a11yNote = a11y.increaseContrast
    ? 'Increase Contrast is on in system settings, so backgrounds stay hidden.'
    : a11y.reduceTransparency
      ? 'Reduce Transparency is on in system settings, so backgrounds stay hidden.'
      : undefined
  const motionNote = a11y.reduceMotion
    ? 'Reduce Motion is on in system settings, so live backgrounds hold a still frame.'
    : undefined

  const lowScrim = bg.kind !== 'none' && bg.scrimOpacity < 40 && wcagContrast(activeTheme.seed.ink, activeTheme.seed.surface) < 7

  const pickImage = async () => {
    try {
      const paths = await renderer?.promptForPaths?.({ files: true, multiple: false, prompt: 'Choose background image' })
      const source = paths?.[0]
      if (!source) return
      const imported = importBackgroundImage(source)
      setSavedImages(listSavedBackgroundImages())
      setBackground(target, {
        kind: 'image',
        image: { path: imported.path, label: imported.label, fit: bg.image?.fit ?? 'cover' },
      })
      setError('')
    } catch (e) {
      setError(problemSentence(e, { action: 'import the image' }))
    }
  }

  const removeSavedImage = (filePath: string) => {
    deleteSavedBackgroundImage(filePath)
    setSavedImages(listSavedBackgroundImages())
    if (bg.image?.path === filePath) {
      setBackground(target, { kind: 'none', image: null })
    }
  }

  const matchThemeToBackground = () => {
    let extracted = null
    if (bg.kind === 'gradient') extracted = extractThemeFromGradient(bg.gradient, target)
    else if (bg.kind === 'live') extracted = extractThemeFromLivePreset(bg.live.preset, target)
    else if (bg.kind === 'image' && bg.image) extracted = extractThemeFromImageFile(bg.image.path, target)
    if (!extracted) {
      setError('Could not extract colors from this image format. Try a PNG or SVG image.')
      return
    }
    setError('')
    const name = `${activeTheme.name} Match`
    saveCustomTheme(
      {
        id: themeSlug(`${name}-${target}`),
        name,
        variant: target,
        category: 'custom',
        builtin: false,
        seed: {
          ...activeTheme.seed,
          ...extracted,
        },
      },
      true,
    )
    toast.success(`Created and applied ${name}.`)
  }

  const sidebarBg = bg.scope === 'draft'
    ? activeTheme.seed.surface
    : hexToRgba(mixHexColors(activeTheme.seed.surface, target === 'dark' ? '#ffffff' : '#000000', 0.06), bg.scope === 'window' || bg.scope === 'sidebar' ? 0.52 : 1)
  const contentBg = bg.scope === 'sidebar'
    ? activeTheme.seed.surface
    : 'transparent'

  return (
    <>
    <div testId="background-error-announcer" role="status" aria-live="polite" aria-label={backgroundErrorSpoken(error)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section
      id="background-canvas"
      title="Background"
      titleAccessory={
        <Segmented
          size="sm"
          testId="background-variant"
          aria-label="Background theme variant"
          options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]}
          value={target}
          onChange={(v) => setTarget(v as ThemeVariant)}
        />
      }
      accessory={
        <>
          {bg.kind !== 'none' && (
            <Button variant="ghost" size="sm" testId="background-match-theme" onClick={matchThemeToBackground}>
              Match theme
            </Button>
          )}
          {bg.kind !== 'none' && (
            <Button variant="ghost" size="sm" testId="background-reset" onClick={() => resetBackground(target)}>
              Reset
            </Button>
          )}
        </>
      }
    >
      <Row searchId="background-type" title="Backdrop" description="Paint a gradient, custom image, or live effect behind Koko." status={a11yNote}>
        <Segmented
          testId="background-kind"
          aria-label="Backdrop type"
          options={KIND_OPTIONS}
          value={bg.kind}
          onChange={(kind) => {
            setError('')
            if (kind === 'image' && !bg.image) {
              void pickImage()
              return
            }
            setBackground(target, { kind: kind as BackgroundKind })
          }}
        />
      </Row>
      {bg.kind !== 'none' && !a11yBlocked && (
        <div key="preview-banner" style={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
          <div
            testId="background-preview"
            style={{
              position: 'relative',
              height: 92,
              borderRadius: 10,
              overflow: 'hidden',
              borderWidth: 1,
              borderColor: t.border,
              backgroundColor: activeTheme.seed.surface,
            }}
          >
            {bg.kind === 'gradient' && (
              <GradientLayer gradient={bg.gradient} opacity={Math.max(0, Math.min(1, bg.opacity / 100))} />
            )}
            {bg.kind === 'image' && bg.image && existsSync(bg.image.path) && (
              <div
                paintTransform={bg.blur > 0 && PATCHED_NATIVE ? { initial: false, animate: { blur: bg.blur, scale: 1 + Math.min(0.18, bg.blur * 0.004) }, transition: { duration: 0 } } : undefined}
                style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none' }}
              >
                <img
                  src={bg.image.path}
                  alt=""
                  objectFit={bg.image.fit}
                  style={{ width: '100%', height: '100%', opacity: Math.max(0, Math.min(1, bg.opacity / 100)), pointerEvents: 'none' }}
                />
              </div>
            )}
            {bg.kind === 'live' && (
              <div
                paintTransform={bg.blur > 0 && PATCHED_NATIVE ? { initial: false, animate: { blur: bg.blur, scale: 1 + Math.min(0.18, bg.blur * 0.004) }, transition: { duration: 0 } } : undefined}
                style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none' }}
              >
                <LiveCanvas
                  staticPreview={a11y.reduceMotion}
                  previewTimeSec={2.1}
                  config={bg.live}
                  variant={target}
                  surfaceHex={activeTheme.seed.surface}
                  accentHex={activeTheme.seed.accent}
                  skillHex={activeTheme.seed.semanticColors.skill}
                />
              </div>
            )}
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
                backgroundColor: hexToRgba(activeTheme.seed.surface, bg.scrimOpacity / 100),
                pointerEvents: 'none',
              }}
            />
            <div style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', pointerEvents: 'none' }}>
              <div
                style={{
                  width: '26%',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  gap: 6,
                  paddingLeft: 12,
                  paddingRight: 10,
                  backgroundColor: sidebarBg,
                  borderRightWidth: 1,
                  borderColor: hexToRgba(activeTheme.seed.ink, 0.14),
                }}
              >
                <div style={{ height: 4, width: '62%', borderRadius: 2, backgroundColor: activeTheme.seed.accent }} />
                <div style={{ height: 3, width: '84%', borderRadius: 2, backgroundColor: activeTheme.seed.ink, opacity: 0.35 }} />
                <div style={{ height: 3, width: '58%', borderRadius: 2, backgroundColor: activeTheme.seed.ink, opacity: 0.22 }} />
              </div>
              <div
                style={{
                  flexGrow: 1,
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  gap: 4,
                  paddingLeft: 16,
                  paddingRight: 16,
                  backgroundColor: contentBg,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: activeTheme.seed.accent, flexShrink: 0 }} />
                  <Label color={activeTheme.seed.ink} size={13} weight={600} truncate>Sample heading</Label>
                </div>
                <Label color={hexToRgba(activeTheme.seed.ink, 0.72)} size={12} truncate>
                  Readable body contrast over your backdrop.
                </Label>
              </div>
            </div>
          </div>
        </div>
      )}
      {bg.kind !== 'none' && !a11yBlocked && (
        <Row searchId="background-scope" title="Show in" description="Choose where the background appears in your window.">
          <Segmented
            testId="background-scope"
            aria-label="Background scope"
            options={SCOPE_OPTIONS}
            value={bg.scope}
            onChange={(scope) => setBackground(target, { scope: scope as BackgroundScope })}
          />
        </Row>
      )}
      {bg.kind === 'gradient' && (
        <div key="gradient-presets" style={{ display: 'flex', flexDirection: 'column' }}>
          <Row searchId="background-presets" title="Gradient presets" description="Pick a starting gradient, including Koko Lime Glow." />
          <div style={{ display: 'flex', gap: 10, paddingLeft: 18, paddingRight: 18, paddingBottom: 16 }}>
            {presets.map((preset) => {
              const selected = bg.gradient.id === preset.id
              return (
                <div
                  key={preset.id}
                  testId={`background-gradient-${preset.id}`}
                  role="button"
                  tabIndex={0}
                  aria-label={preset.label}
                  aria-pressed={selected}
                  onClick={() => setBackground(target, { gradient: { ...preset, stops: [...preset.stops] as typeof bg.gradient.stops } })}
                  onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setBackground(target, { gradient: { ...preset, stops: [...preset.stops] as typeof bg.gradient.stops } }) }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    flexGrow: 1,
                    flexBasis: 0,
                    minWidth: 0,
                    gap: 6,
                    padding: 5,
                    borderRadius: 9,
                    borderWidth: selected ? 1.5 : 1,
                    borderColor: selected ? c.accent : t.border,
                    backgroundColor: selected ? c.acc(0.06) : c.ink(0.02),
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ position: 'relative', height: 36, borderRadius: 5, overflow: 'hidden', pointerEvents: 'none' }}>
                    <GradientLayer gradient={preset} />
                  </div>
                  <Label color={selected ? c.accentFg : t.text} size={11} weight={selected ? 600 : 500} truncate>
                    {preset.label}
                  </Label>
                </div>
              )
            })}
          </div>
        </div>
      )}
      {bg.kind === 'gradient' && (
        <Row searchId="background-angle" title="Angle" description="Direction of the gradient blend.">
          <Slider
            testId="background-gradient-angle"
            aria-label="Gradient angle"
            ariaValueText={`${bg.gradient.angle} degrees`}
            value={bg.gradient.angle}
            min={0}
            max={360}
            valueLabel={`${bg.gradient.angle}°`}
            onChange={(angle) => previewBackground(target, { gradient: { ...bg.gradient, angle } })}
            onCommit={(angle) => setBackground(target, { gradient: { ...bg.gradient, angle } })}
          />
        </Row>
      )}
      {bg.kind === 'gradient' && (
        <div key="gradient-colors" style={{ display: 'flex', flexDirection: 'column' }}>
          <Row searchId="background-colors" title="Colors" description="Customize the gradient stops." />
          <div style={{ display: 'flex', gap: 12, paddingLeft: 18, paddingRight: 18, paddingBottom: 16 }}>
            <div style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>
              <ColorField
                label="Start"
                value={bg.gradient.stops[0]}
                onChange={(hex) => {
                  const nextStops = [...bg.gradient.stops] as typeof bg.gradient.stops
                  nextStops[0] = hex
                  setBackground(target, { gradient: { ...bg.gradient, id: 'custom', label: 'Custom', stops: nextStops } })
                }}
              />
            </div>
            <div style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>
              <ColorField
                label="End"
                value={bg.gradient.stops[bg.gradient.stops.length - 1]!}
                onChange={(hex) => {
                  const nextStops = [...bg.gradient.stops] as typeof bg.gradient.stops
                  nextStops[nextStops.length - 1] = hex
                  setBackground(target, { gradient: { ...bg.gradient, id: 'custom', label: 'Custom', stops: nextStops } })
                }}
              />
            </div>
          </div>
        </div>
      )}
      {bg.kind === 'image' && (
        <Row searchId="background-image" title="Image" description={bg.image ? bg.image.label : 'Copies your image into Koko storage (max 25 MB).'} status={error || undefined}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {savedImages.slice(0, 4).map((item) => {
              const selected = bg.image?.path === item.path
              return (
                <div key={item.path} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label={`Use ${item.label}`}
                    onClick={() => setBackground(target, { kind: 'image', image: { path: item.path, label: item.label, fit: bg.image?.fit ?? 'cover' } })}
                    onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setBackground(target, { kind: 'image', image: { path: item.path, label: item.label, fit: bg.image?.fit ?? 'cover' } }) }}
                    style={{
                      width: 36,
                      height: 24,
                      borderRadius: 5,
                      overflow: 'hidden',
                      borderWidth: selected ? 2 : 1,
                      borderColor: selected ? c.accent : t.border,
                      cursor: 'pointer',
                    }}
                  >
                    <img src={item.path} alt="" objectFit="cover" style={{ width: '100%', height: '100%', pointerEvents: 'none' }} />
                  </div>
                  <Button variant="ghost" size="sm" label={`Remove ${item.label}`} onClick={() => removeSavedImage(item.path)}>×</Button>
                </div>
              )
            })}
            <Button variant="secondary" size="sm" testId="background-choose-image" onClick={() => void pickImage()}>
              Choose image…
            </Button>
          </div>
        </Row>
      )}
      {bg.kind === 'image' && (
        <Row searchId="background-image-fit" title="Image fit" description="How the image scales to fill the window.">
          <Segmented
            testId="background-image-fit"
            aria-label="Image fit"
            options={FIT_OPTIONS}
            value={bg.image?.fit ?? 'cover'}
            onChange={(fit) => bg.image && setBackground(target, { image: { ...bg.image, fit: fit as ImageFit } })}
          />
        </Row>
      )}
      {bg.kind === 'live' && (
        <div key="live-presets" style={{ display: 'flex', flexDirection: 'column' }}>
          <Row searchId="background-live-preset" title="Live effect" description="Low-power procedural backdrop rendered inside Koko." status={motionNote} />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, paddingLeft: 18, paddingRight: 18, paddingBottom: 16 }}>
            {LIVE_PRESETS.map((preset) => {
              const selected = bg.live.preset === preset.id
              return (
                <div
                  key={preset.id}
                  testId={`background-live-${preset.id}`}
                  role="button"
                  tabIndex={0}
                  aria-label={preset.name}
                  aria-pressed={selected}
                  onClick={() => setBackground(target, { live: { ...bg.live, preset: preset.id, reactive: preset.defaultReactive || bg.live.reactive } })}
                  onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setBackground(target, { live: { ...bg.live, preset: preset.id, reactive: preset.defaultReactive || bg.live.reactive } }) }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    width: '31.5%',
                    minWidth: 175,
                    flexGrow: 1,
                    padding: 5,
                    gap: 6,
                    borderRadius: 9,
                    borderWidth: selected ? 1.5 : 1,
                    borderColor: selected ? c.accent : t.border,
                    backgroundColor: selected ? c.acc(0.06) : c.ink(0.02),
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ position: 'relative', width: '100%', height: 46, borderRadius: 5, overflow: 'hidden', pointerEvents: 'none' }}>
                    <LiveCanvas
                      staticPreview
                      previewTimeSec={2.1}
                      config={{ ...bg.live, preset: preset.id, intensity: 75 }}
                      variant={target}
                      surfaceHex={activeTheme.seed.surface}
                      accentHex={activeTheme.seed.accent}
                      skillHex={activeTheme.seed.semanticColors.skill}
                    />
                  </div>
                  <Label color={selected ? c.accentFg : t.text} size={11} weight={selected ? 600 : 500} truncate>
                    {preset.name}
                  </Label>
                </div>
              )
            })}
          </div>
        </div>
      )}
      {bg.kind === 'live' && (
        <Row searchId="background-live-speed" title="Motion speed" description="Adjust how fast the live backdrop drifts.">
          <Slider
            testId="background-live-speed"
            aria-label="Motion speed"
            ariaValueText={`${bg.live.speed} percent`}
            value={bg.live.speed}
            min={25}
            max={200}
            valueLabel={`${bg.live.speed}%`}
            onChange={(speed) => previewBackground(target, { live: { ...bg.live, speed } })}
            onCommit={(speed) => setBackground(target, { live: { ...bg.live, speed } })}
          />
        </Row>
      )}
      {bg.kind === 'live' && (
        <Row searchId="background-live-intensity" title="Intensity" description="Strength of the colors and glow.">
          <Slider
            testId="background-live-intensity"
            aria-label="Live background intensity"
            ariaValueText={`${bg.live.intensity} percent`}
            value={bg.live.intensity}
            min={10}
            max={100}
            valueLabel={`${bg.live.intensity}%`}
            onChange={(intensity) => previewBackground(target, { live: { ...bg.live, intensity } })}
            onCommit={(intensity) => setBackground(target, { live: { ...bg.live, intensity } })}
          />
        </Row>
      )}
      {bg.kind === 'live' && (
        <Row searchId="background-live-reactive" title="React to agents" description="Drift gently while an agent runs and tint amber when approval is waiting.">
          <Switch
            testId="background-live-reactive"
            aria-label="React to agents"
            checked={bg.live.reactive}
            onCheckedChange={(reactive) => setBackground(target, { live: { ...bg.live, reactive } })}
          />
        </Row>
      )}
      {bg.kind === 'live' && (
        <Row searchId="background-live-pause" title="Pause in background" description="Stop animation updates whenever Koko is not the focused window.">
          <Switch
            testId="background-live-pause"
            aria-label="Pause in background"
            checked={bg.live.pauseWhenUnfocused}
            onCheckedChange={(pauseWhenUnfocused) => setBackground(target, { live: { ...bg.live, pauseWhenUnfocused } })}
          />
        </Row>
      )}
      {(bg.kind === 'image' || bg.kind === 'live') && (
        <Row searchId="background-blur" title="Backdrop blur" description="Soften details behind your text and panels.">
          <Slider
            testId="background-blur"
            aria-label="Backdrop blur"
            ariaValueText={`${bg.blur} pixels`}
            value={bg.blur}
            min={0}
            max={40}
            valueLabel={bg.blur === 0 ? 'Off' : `${bg.blur} px`}
            onChange={(blur) => previewBackground(target, { blur })}
            onCommit={(blur) => setBackground(target, { blur })}
          />
        </Row>
      )}
      {bg.kind !== 'none' && (
        <Row searchId="background-scrim" title="Readability tint"
          description="Layer your theme surface over the backdrop so text stays easy to read."
          status={lowScrim ? 'Low tint may reduce text contrast over bright artwork.' : undefined}
        >
          <Slider
            testId="background-scrim"
            aria-label="Readability tint"
            ariaValueText={`${bg.scrimOpacity} percent`}
            value={bg.scrimOpacity}
            min={0}
            max={95}
            valueLabel={`${bg.scrimOpacity}%`}
            onChange={(scrimOpacity) => previewBackground(target, { scrimOpacity })}
            onCommit={(scrimOpacity) => setBackground(target, { scrimOpacity })}
          />
        </Row>
      )}
    </Section>
    </>
  )
}

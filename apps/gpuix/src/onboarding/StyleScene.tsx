// Step 3 of 4 (Look & Feel): centered bounded controls paired with an aspect-locked Live Miniature
// Koko Workbench. Every pick writes directly to Koko's real stores and updates live.
import { useGpuix, useWindowSize } from '@gpuix/react'
import { useMemo, useState } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { importBackgroundImage } from '../background/assets.ts'
import { LiveCanvas } from '../background/LiveCanvas.tsx'
import { GRADIENT_PRESETS } from '../background/model.ts'
import { GradientLayer } from '../background/WindowBackground.tsx'
import { setComposerShape, useComposerShape, type ComposerShape } from '../composer/surface.ts'
import { setDiffSettings, useDiffSettings, type DiffLayout } from '../dock/diffSettings.ts'
import { glyph, Icon } from '../icons.tsx'
import { ICON_SETS, setIconSet, useIconSet } from '../icons/iconSets.ts'
import { useControls } from '../kit/controls.ts'
import { Segmented } from '../kit/Segmented.tsx'
import { Switch } from '../kit/Switch.tsx'
import { setIconAnimation, useIconAnimation } from '../motion/iconMotion.ts'
import { DESKTOP_MATERIAL } from '../platform/desktopMaterial.ts'
import { setAppearance, setWindowMaterial, useAppearance, type Appearance } from '../settings/appearance.ts'
import { toast } from '../shell/toasts.tsx'
import { listThemesForVariant, mixHexColors } from '../theme/catalog.ts'
import { getResolvedBackground, getResolvedThemeDef, resetBackground, selectTheme, setBackground, useThemeStudio } from '../theme/store.ts'
import { FONT_MONO } from '../theme.ts'
import { setTranscriptDensity, useTranscriptDensity, type TranscriptDensity } from '../transcript/density.ts'
import { Label, LOGO_SVG, useTheme } from '../ui.tsx'
import { goFrom } from './flow.ts'
import { materialPatch, windowMaterialAvailable } from './model.ts'
import { canvasColor, SceneHeading, useScenePrimary } from './sceneKit.tsx'
import { STEP_FOOTER_H, StepFooter } from './StepFooter.tsx'
import { STEP_BAR_H } from './Welcome.tsx'

const CURATED_THEME_IDS = ['koko', 'koko-pitch', 'koko-lime', 'catppuccin', 'tokyo-night', 'nord', 'dracula', 'linear'] as const

const COMPOSER_OPTIONS = [
  { value: 'attached', label: 'Attached' },
  { value: 'flat', label: 'Flat' },
  { value: 'legacy', label: 'Legacy' },
] as const

const DENSITY_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'hide-successful', label: 'Hide done' },
  { value: 'minimal', label: 'Minimal' },
] as const

const DIFF_OPTIONS = [
  { value: 'unified', label: 'Unified' },
  { value: 'split', label: 'Side by side' },
] as const

type BackdropChoice = 'solid' | 'glass' | 'gradient' | 'live' | 'image'

export function StyleScene() {
  const t = useTheme()
  const { renderer } = useGpuix()
  const dark = t.variant === 'dark'
  const size = useWindowSize({ intervalMs: 300 })
  const width = size?.width ?? 1440
  const height = size?.height ?? 900

  const prefs = useAppearance()
  const studio = useThemeStudio()
  const iconSetId = useIconSet()
  const iconAnim = useIconAnimation()
  const composerShape = useComposerShape()
  const density = useTranscriptDensity()
  const diff = useDiffSettings()
  const [pickingImage, setPickingImage] = useState(false)

  const variant = t.variant
  const activeTheme = getResolvedThemeDef(variant)
  const bg = getResolvedBackground(variant)
  const winMat = prefs.window[variant]
  const glassAvailable = windowMaterialAvailable(DESKTOP_MATERIAL)

  const curatedThemes = useMemo(() => {
    const all = listThemesForVariant(variant, studio.customThemes)
    const picked: typeof all = []
    for (const id of CURATED_THEME_IDS) {
      const hit = all.find((item) => item.id === id)
      if (hit && picked.length < 6) picked.push(hit)
    }
    for (const item of all) {
      if (picked.length >= 6) break
      if (!picked.some((p) => p.id === item.id)) picked.push(item)
    }
    return picked
  }, [variant, studio.customThemes])

  const backdropChoice: BackdropChoice = bg.kind === 'gradient'
    ? 'gradient'
    : bg.kind === 'live'
      ? 'live'
      : bg.kind === 'image'
        ? 'image'
        : winMat.material === 'translucent' && glassAvailable
          ? 'glass'
          : 'solid'

  const applyBackdrop = async (choice: BackdropChoice) => {
    try {
      if (choice === 'solid') {
        resetBackground(variant)
        if (glassAvailable) setWindowMaterial(variant, materialPatch('solid'))
        return
      }
      if (choice === 'glass') {
        resetBackground(variant)
        if (glassAvailable) setWindowMaterial(variant, materialPatch('sidebar'))
        return
      }
      if (choice === 'gradient') {
        const preset = GRADIENT_PRESETS[variant][0]!
        setBackground(variant, {
          kind: 'gradient',
          scope: 'window',
          gradient: { ...preset, stops: [...preset.stops] as typeof bg.gradient.stops },
        })
        return
      }
      if (choice === 'live') {
        setBackground(variant, {
          kind: 'live',
          scope: 'window',
          live: { ...bg.live, preset: 'lime-aurora' },
        })
        return
      }
      if (choice === 'image') {
        setPickingImage(true)
        const paths = await renderer?.promptForPaths?.({ files: true, multiple: false, prompt: 'Choose background image' })
        const source = paths?.[0]
        if (!source) return
        const imported = importBackgroundImage(source)
        setBackground(variant, {
          kind: 'image',
          scope: 'window',
          image: { path: imported.path, label: imported.label, fit: bg.image?.fit ?? 'cover' },
        })
      }
    } catch {
      toast.error('Couldn’t update the backdrop.', { description: 'Change it anytime in Settings › Appearance.' })
    } finally {
      setPickingImage(false)
    }
  }

  const next = () => goFrom('style', 'connect')
  useScenePrimary('style', next)

  const stacked = width < 1020
  const padX = 32
  const stageW = Math.min(1120, Math.max(320, width - padX * 2))
  const availH = Math.max(460, height - STEP_BAR_H - STEP_FOOTER_H)
  const centerVertically = !stacked && availH > 640
  const gap = 24
  const leftW = stacked ? stageW : 444
  const rightW = stacked ? stageW : stageW - leftW - gap
  const panelBg = dark ? '#131316' : '#FFFFFF'
  const chipBgOn = dark ? '#1E2616' : '#E7F1FC'
  const chipEdgeOn = dark ? '#46582D' : '#A8CEF5'
  const chipInkOn = dark ? KOKO_COLORS.lime : '#0169CC'

  const backdropLabel = backdropChoice === 'solid'
    ? 'Solid'
    : backdropChoice === 'glass'
      ? 'Glass sidebar'
      : backdropChoice === 'gradient'
        ? bg.gradient.label
        : backdropChoice === 'live'
          ? 'Live aurora'
          : 'Custom image'

  const iconLabel = ICON_SETS.find((s) => s.id === iconSetId)?.label ?? iconSetId

  return (
    <div
      testId="onboarding-prefs"
      style={{
        position: 'absolute',
        left: 0,
        top: STEP_BAR_H,
        right: 0,
        bottom: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: canvasColor(t),
      }}
    >
      {/* Centered bounded stage */}
      <div
        style={{
          flexGrow: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: centerVertically ? 'center' : 'flex-start',
          paddingLeft: padX,
          paddingRight: padX,
          paddingTop: centerVertically ? 0 : 18,
          paddingBottom: centerVertically ? 0 : 18,
          overflowY: 'scroll',
        }}
      >
        <div
          style={{
            width: stageW,
            display: 'flex',
            flexDirection: 'column',
            gap: 18,
          }}
        >
          {/* Header */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}>
            <SceneHeading id="style" label="Shape your workbench">
              <div style={{ width: '100%', display: 'flex', alignItems: 'flex-start' }}>
                <Label color={t.text} size={24} lineHeight={30} weight={700}>Shape your workbench</Label>
              </div>
            </SceneHeading>
            <Label color={t.textSecondary} size={13.5} lineHeight={19}>
              Pick a theme, backdrop, icon set, and layout. Every choice updates live.
            </Label>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: stacked ? 'column' : 'row',
              alignItems: 'stretch',
              gap,
            }}
          >
            {/* Left column: Controls */}
            <div style={{ width: leftW, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 15 }}>
              {/* 1. Mode */}
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <Label color={t.textSecondary} size={12} lineHeight={16} weight={600}>Mode</Label>
                <Segmented
                  testId="onboarding-theme-mode"
                  aria-label="Appearance mode"
                  options={[
                    { value: 'light', label: 'Light' },
                    { value: 'dark', label: 'Dark' },
                    { value: 'system', label: 'System' },
                  ]}
                  value={prefs.theme}
                  onChange={(value) => {
                    try { setAppearance({ theme: value as Appearance }) } catch { toast.error('Couldn’t save the theme.') }
                  }}
                />
              </div>

              {/* 2. Color Theme Studio swatches */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <Label color={t.textSecondary} size={12} lineHeight={16} weight={600}>Color theme</Label>
                  <Label color={t.textTertiary} size={11.5} lineHeight={16}>More in Settings</Label>
                </div>
                <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {curatedThemes.map((def) => {
                    const selected = def.id === activeTheme.id
                    const sb = mixHexColors(def.seed.surface, def.variant === 'dark' ? '#ffffff' : '#000000', 0.08)
                    const cardW = Math.floor((leftW - 16) / 3)
                    return (
                      <div
                        key={`${def.variant}:${def.id}`}
                        testId={`onboarding-theme-${def.id}`}
                        role="button"
                        tabIndex={0}
                        aria-pressed={selected}
                        onClick={() => selectTheme(variant, def.id)}
                        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') selectTheme(variant, def.id) }}
                        style={{
                          display: 'flex',
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 8,
                          width: cardW,
                          height: 44,
                          paddingLeft: 8,
                          paddingRight: 8,
                          borderRadius: 10,
                          cursor: 'pointer',
                          backgroundColor: panelBg,
                          borderWidth: selected ? 1.5 : 1,
                          borderColor: selected ? (dark ? KOKO_COLORS.lime : '#0169CC') : t.cardEdge,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            width: 32,
                            height: 28,
                            borderRadius: 6,
                            overflow: 'hidden',
                            borderWidth: 1,
                            borderColor: mixHexColors(def.seed.surface, def.seed.ink, 0.2),
                            backgroundColor: def.seed.surface,
                            flexShrink: 0,
                            pointerEvents: 'none',
                          }}
                        >
                          <div style={{ width: 10, height: '100%', backgroundColor: sb }} />
                          <div style={{ flexGrow: 1, display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', padding: 4 }}>
                            <div style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: def.seed.accent }} />
                          </div>
                        </div>
                        <Label color={selected ? t.text : t.textSecondary} size={11.5} lineHeight={16} weight={selected ? 600 : 500} truncate style={{ pointerEvents: 'none' }}>
                          {def.name.replace('Catppuccin Mocha', 'Catppuccin')}
                        </Label>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* 3. Backdrop & Window */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <Label color={t.textSecondary} size={12} lineHeight={16} weight={600}>Backdrop & window</Label>
                <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {([
                    { id: 'solid', label: 'Solid' },
                    ...(glassAvailable ? [{ id: 'glass', label: 'Glass sidebar' }] : []),
                    { id: 'gradient', label: dark ? 'Gradient · Lime' : 'Gradient · Mist' },
                    { id: 'live', label: 'Live aurora' },
                    { id: 'image', label: pickingImage ? 'Choosing…' : 'Image…' },
                  ] as const).map((opt) => {
                    const selected = backdropChoice === opt.id
                    return (
                      <div
                        key={opt.id}
                        testId={`onboarding-backdrop-${opt.id}`}
                        role="button"
                        tabIndex={0}
                        aria-pressed={selected}
                        onClick={() => void applyBackdrop(opt.id as BackdropChoice)}
                        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') void applyBackdrop(opt.id as BackdropChoice) }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          height: 28,
                          paddingLeft: 10,
                          paddingRight: 10,
                          borderRadius: 8,
                          cursor: 'pointer',
                          backgroundColor: selected ? chipBgOn : panelBg,
                          borderWidth: 1,
                          borderColor: selected ? chipEdgeOn : t.cardEdge,
                        }}
                      >
                        <Label color={selected ? chipInkOn : t.textSecondary} size={11.5} lineHeight={16} weight={selected ? 600 : 500} style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}>
                          {opt.label}
                        </Label>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* 4. Icon Set */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <Label color={t.textSecondary} size={12} lineHeight={16} weight={600}>Icon set</Label>
                  <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <Label color={t.textSecondary} size={11.5} lineHeight={16}>Animate</Label>
                    <Switch testId="onboarding-icon-anim" aria-label="Animate icons" checked={iconAnim} onCheckedChange={setIconAnimation} />
                  </div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {ICON_SETS.map((set) => {
                    const selected = set.id === iconSetId
                    const iconCardW = Math.floor((leftW - 12) / 3)
                    return (
                      <div
                        key={set.id}
                        testId={`onboarding-icon-set-${set.id}`}
                        role="button"
                        tabIndex={0}
                        aria-pressed={selected}
                        onClick={() => setIconSet(set.id)}
                        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setIconSet(set.id) }}
                        style={{
                          display: 'flex',
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 6,
                          width: iconCardW,
                          height: 30,
                          paddingLeft: 9,
                          paddingRight: 9,
                          borderRadius: 8,
                          cursor: 'pointer',
                          backgroundColor: selected ? chipBgOn : panelBg,
                          borderWidth: 1,
                          borderColor: selected ? chipEdgeOn : t.cardEdge,
                        }}
                      >
                        <Icon source={glyph('home-01')} set={set.id} size={13} color={selected ? chipInkOn : t.textSecondary} style={{ flexShrink: 0 }} />
                        <Label color={selected ? chipInkOn : t.textSecondary} size={11.5} lineHeight={16} weight={selected ? 600 : 500} truncate style={{ pointerEvents: 'none' }}>
                          {set.label}
                        </Label>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* 5. Workbench comfort */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 14, borderRadius: 12, backgroundColor: panelBg, borderWidth: 1, borderColor: t.cardEdge }}>
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <Label color={t.text} size={12.5} lineHeight={18} weight={500}>Composer</Label>
                  <Segmented
                    testId="onboarding-composer-style"
                    aria-label="Composer style"
                    size="sm"
                    options={COMPOSER_OPTIONS}
                    value={composerShape}
                    onChange={(value) => setComposerShape(value as ComposerShape)}
                  />
                </div>

                <div style={{ height: 1, backgroundColor: t.borderLight }} />

                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <Label color={t.text} size={12.5} lineHeight={18} weight={500}>Tool calls</Label>
                  <Segmented
                    testId="onboarding-tool-density"
                    aria-label="Tool calls density"
                    size="sm"
                    options={DENSITY_OPTIONS}
                    value={density === 'hide-all' ? 'minimal' : density}
                    onChange={(value) => setTranscriptDensity(value as TranscriptDensity)}
                  />
                </div>

                <div style={{ height: 1, backgroundColor: t.borderLight }} />

                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <Label color={t.text} size={12.5} lineHeight={18} weight={500}>Diff layout</Label>
                  <Segmented
                    testId="onboarding-diff-layout"
                    aria-label="Default diff layout"
                    size="sm"
                    options={DIFF_OPTIONS}
                    value={diff.layout}
                    onChange={(value) => setDiffSettings({ layout: value as DiffLayout })}
                  />
                </div>
              </div>
            </div>

            {/* Right column: Live Miniature Koko Workbench matched flush to controls height */}
            <div style={{ width: rightW, flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
              <LiveWorkbenchPreview
                width={rightW}
                height={stacked ? 400 : undefined}
                composerShape={composerShape}
                density={density}
                diffLayout={diff.layout}
              />
            </div>
          </div>
        </div>
      </div>

      <StepFooter
        backLabel="Projects"
        onBack={() => goFrom('style', 'projects')}
        summary={`Theme: ${activeTheme.name} · Backdrop: ${backdropLabel} · ${iconLabel} icons`}
        primaryLabel="Continue"
        primaryTestId="onboarding-style-continue"
        onPrimary={next}
      />
    </div>
  )
}

function LiveWorkbenchPreview({
  width,
  height,
  composerShape,
  density,
  diffLayout,
}: {
  width: number
  height?: number
  composerShape: ComposerShape
  density: TranscriptDensity
  diffLayout: DiffLayout
}) {
  const t = useTheme()
  const c = useControls()
  const dark = t.variant === 'dark'
  const studio = useThemeStudio()
  const themeDef = getResolvedThemeDef(t.variant)
  const bg = getResolvedBackground(t.variant)
  const sidebarTint = mixHexColors(themeDef.seed.surface, dark ? '#ffffff' : '#000000', 0.06)
  const railTint = mixHexColors(themeDef.seed.surface, dark ? '#ffffff' : '#000000', 0.03)
  const hasBg = bg.kind !== 'none'
  const showTools = density !== 'minimal'

  // Touch studio snapshot so re-renders follow theme studio updates.
  void studio

  return (
    <div
      testId="onboarding-live-workbench"
      style={{
        position: 'relative',
        width,
        ...(height ? { height } : { flexGrow: 1, minHeight: 420 }),
        borderRadius: 14,
        overflow: 'hidden',
        borderWidth: 1,
        borderColor: t.cardEdge,
        backgroundColor: themeDef.seed.surface,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Live Backdrop Layer */}
      {bg.kind === 'gradient' && <GradientLayer gradient={bg.gradient} opacity={Math.max(0.15, bg.opacity / 100)} />}
      {bg.kind === 'live' && (
        <div style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none' }}>
          <LiveCanvas
            staticPreview
            previewTimeSec={2.4}
            config={bg.live}
            variant={t.variant}
            surfaceHex={themeDef.seed.surface}
            accentHex={themeDef.seed.accent}
            skillHex={themeDef.seed.semanticColors.skill}
          />
        </div>
      )}
      {bg.kind === 'image' && bg.image && (
        <img src={bg.image.path} alt="" objectFit={bg.image.fit} style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', opacity: bg.opacity / 100, pointerEvents: 'none' }} />
      )}

      {/* Window chrome */}
      <div style={{ position: 'relative', height: 32, display: 'flex', flexDirection: 'row', alignItems: 'center', paddingLeft: 12, paddingRight: 12, gap: 6, flexShrink: 0 }}>
        <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: t.textTertiary, opacity: 0.45 }} />
        <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: t.textTertiary, opacity: 0.45 }} />
        <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: t.textTertiary, opacity: 0.45 }} />
        <Label color={t.textSecondary} size={11} lineHeight={16} weight={500} style={{ marginLeft: 10 }}>
          koko · Redesign onboarding flow
        </Label>
      </div>

      {/* App Shell: Rail + Sidebar + Main Workspace Card */}
      <div style={{ position: 'relative', flexGrow: 1, minHeight: 0, display: 'flex', flexDirection: 'row', paddingRight: 8, paddingBottom: 8 }}>
        {/* Left app rail */}
        <div
          style={{
            width: 38,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            paddingTop: 8,
            gap: 12,
            backgroundColor: hasBg ? 'transparent' : railTint,
            flexShrink: 0,
          }}
        >
          <svg source={LOGO_SVG} style={{ width: 18, height: 18, color: themeDef.seed.accent }} />
          <Icon source={glyph('home-01')} size={15} color={themeDef.seed.accent} />
          <Icon source={glyph('folder-01')} size={15} color={t.textSecondary} />
          <Icon source={glyph('notification-03')} size={15} color={t.textSecondary} />
          <div style={{ flexGrow: 1 }} />
          <Icon source={glyph('settings-01')} size={15} color={t.textSecondary} />
        </div>

        {/* Sidebar */}
        <div
          style={{
            width: 152,
            display: 'flex',
            flexDirection: 'column',
            paddingLeft: 10,
            paddingRight: 10,
            paddingTop: 8,
            gap: 6,
            backgroundColor: hasBg ? 'transparent' : sidebarTint,
            flexShrink: 0,
          }}
        >
          <Label color={t.textTertiary} size={9.5} lineHeight={13} weight={700}>PROJECTS</Label>
          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, height: 24, paddingLeft: 8, borderRadius: 7, backgroundColor: c.acc(0.14) }}>
            <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: themeDef.seed.accent }} />
            <Label color={t.text} size={11.5} lineHeight={16} weight={600}>koko</Label>
          </div>
          <Label color={t.text} size={11} lineHeight={15} weight={500} style={{ paddingLeft: 14 }}>Onboarding overhaul</Label>
          <Label color={t.textSecondary} size={11} lineHeight={15} style={{ paddingLeft: 14 }}>Gargantua ASCII LUT</Label>
          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6, paddingLeft: 8 }}>
            <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: '#60A5FA' }} />
            <Label color={t.textSecondary} size={11.5} lineHeight={16} weight={500}>toco-app-v2</Label>
          </div>
          <Label color={t.textTertiary} size={11} lineHeight={15} style={{ paddingLeft: 14 }}>Checkout promo copy</Label>
        </div>

        {/* Main Workspace Card */}
        <div
          style={{
            flexGrow: 1,
            minWidth: 0,
            borderRadius: 10,
            backgroundColor: themeDef.seed.surface,
            borderWidth: 1,
            borderColor: t.borderLight,
            padding: 16,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          {/* User bubble */}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <div style={{ maxWidth: '82%', paddingLeft: 12, paddingRight: 12, paddingTop: 7, paddingBottom: 7, borderRadius: 12, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight }}>
              <Label color={t.text} size={11} lineHeight={15}>Wire Gargantua into Welcome at 12.5 fps.</Label>
            </div>
          </div>

          {/* Tool fold row (responds to density live!) */}
          {showTools && (
            <Label color={t.textTertiary} size={11} lineHeight={15} weight={500}>
              {density === 'all' ? '▾ Edited Gargantua.tsx · ran gargantuaEngine.test.ts (4 pass)' : '▸ Edited 2 files · ran 1 test · 0.4 ms/frame'}
            </Label>
          )}

          {/* Assistant prose (full width, Reading Rule) */}
          <Label color={t.text} size={11.5} lineHeight={17}>
            Done. The Gargantua grid precomputes its lensing LUT once on mount and batches glyphs into 4 monospace color layers.
          </Label>

          {/* Diff preview (responds to Unified / Side by side live!) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 8, borderRadius: 8, backgroundColor: dark ? '#161619' : '#F7F6F2', borderWidth: 1, borderColor: t.borderLight }}>
            <Label font={FONT_MONO} color={t.textSecondary} size={10} lineHeight={14}>Gargantua.tsx   +18  −4</Label>
            {diffLayout === 'split' ? (
              <div style={{ display: 'flex', flexDirection: 'row', gap: 6 }}>
                <div style={{ flexGrow: 1, flexBasis: 0, padding: 4, borderRadius: 4, backgroundColor: dark ? '#301B1B' : '#FCEBEA' }}>
                  <Label font={FONT_MONO} color={themeDef.seed.semanticColors.diffRemoved} size={9.5} lineHeight={13}>- FPS = 60</Label>
                </div>
                <div style={{ flexGrow: 1, flexBasis: 0, padding: 4, borderRadius: 4, backgroundColor: dark ? '#162A1D' : '#E6F5EC' }}>
                  <Label font={FONT_MONO} color={themeDef.seed.semanticColors.diffAdded} size={9.5} lineHeight={13}>+ TICK_MS = 80</Label>
                </div>
              </div>
            ) : (
              <>
                <div style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 3, backgroundColor: dark ? '#301B1B' : '#FCEBEA' }}>
                  <Label font={FONT_MONO} color={themeDef.seed.semanticColors.diffRemoved} size={9.5} lineHeight={13}>- const FPS = 60 // redraws every vsync</Label>
                </div>
                <div style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 3, backgroundColor: dark ? '#162A1D' : '#E6F5EC' }}>
                  <Label font={FONT_MONO} color={themeDef.seed.semanticColors.diffAdded} size={9.5} lineHeight={13}>+ const TICK_MS = 80 // 12.5 fps stepped ASCII</Label>
                </div>
              </>
            )}
          </div>

          <div style={{ flexGrow: 1 }} />

          {/* Live Composer preview (responds to Attached / Flat / Legacy!) */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: composerShape === 'legacy' ? 10 : 6,
              padding: composerShape === 'flat' ? 10 : 12,
              borderRadius: composerShape === 'flat' ? 10 : 14,
              backgroundColor: composerShape === 'flat' ? 'transparent' : t.surface,
              borderWidth: 1,
              borderColor: t.border,
            }}
          >
            <Label color={t.textTertiary} size={11.5} lineHeight={16}>Ask Claude Code to refine anything…</Label>
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', flexDirection: 'row', gap: 6 }}>
                <div style={{ height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 11, backgroundColor: t.buttonSecondary, display: 'flex', alignItems: 'center' }}>
                  <Label color={t.text} size={10} lineHeight={14} weight={500}>Claude · High</Label>
                </div>
                <div style={{ height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 11, backgroundColor: t.buttonSecondary, display: 'flex', alignItems: 'center' }}>
                  <Label color={t.textSecondary} size={10} lineHeight={14} weight={500}>Ask</Label>
                </div>
              </div>
              <div style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: themeDef.seed.accent, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Label color={dark ? '#141414' : '#FFFFFF'} size={12} lineHeight={14} weight={700}>↑</Label>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

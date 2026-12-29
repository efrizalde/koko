import { setComposerShape } from '../composer/surface.ts'
import { ComposerStyle } from './ComposerStyle.tsx'
import { OwnBubbleColorRow } from './OwnBubbleColor.tsx'
import { IconSetPicker } from './IconPacks.tsx'
import { ThemePicker } from './ThemePicker.tsx'
import { BackgroundSettings } from './BackgroundSettings.tsx'
import { appearanceErrorSpoken } from './appearanceErrorSpoken.ts'
// Settings › Appearance (desktop `SettingsScreen.tsx` `Appearance`): the three theme cards, then the window
// material of each theme variant (`platform/translucency.ts`): Solid or Translucent, Sidebar only, and an Advanced
// section with Contrast, Sidebar opacity, Content opacity, Surface opacity and Blur. The variant in use comes first. Everything
// applies live: the theme re-themes the app and the window, and the sliders preview while held and save on release
// (`settings/appearance.ts`).
import { problemSentence } from '../problems/sentence.ts'
import { useEffect, useRef, useState } from 'react'
import type { PaintTransformProps } from '@gpuix/native/host'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { enterTransform } from '../motion/kit.tsx'
import { PageBlock, Row, Section, SectionHeading } from './controls.tsx'
import type { AppearancePage } from './appearancePages.ts'
import { customizedProp } from './customized.ts'
import { mixHexColors } from '../theme/catalog.ts'
import { getResolvedBackground, getResolvedThemeDef, useThemeStudio } from '../theme/store.ts'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { Segmented } from '../kit/Segmented.tsx'
import { Slider } from '../kit/Slider.tsx'
import { FocusRing, Switch, useFocusRing } from '../kit/Switch.tsx'
import { useAccessibilityDisplay } from '../platform/material.ts'
import { solidReason } from '../platform/osDisplay.ts'
import { raisedFill, useGlass } from '../platform/glass.ts'
import {
  BLUR_MAX, BLUR_MIN, CONTRAST_MAX, OPACITY_MIN, SURFACE_DEFAULT, VIBRANCY_EQUIVALENT_BLUR, advancedDefaults, isAdvancedDefault, isSidebarOnly, type ThemeVariant,
} from '../platform/translucency.ts'
import { useBlurUnavailable } from '../shell/windowMaterial.ts'
import { BLUR_STRENGTH, DESKTOP_MATERIAL, WINDOW_MATERIAL_DESCRIPTION } from '../platform/desktopMaterial.ts'
import { previewWindowMaterial, setAppearance, setWindowMaterial, useAppearance } from './appearance.ts'
import { UI_ZOOM_STEPS, availableSteps, formatZoom, setUiZoom, useUiZoom } from '../shell/uiZoom.ts'
import { setTranscriptDensity, useTranscriptDensity, type TranscriptDensity } from '../transcript/density.ts'
import { osLabels } from '../platform/os.ts'
import { setMathEnabled, useMathEnabled } from '../transcript/mathSetting.ts'
import { EVENT_DENSITY_DESCRIPTIONS, EVENT_DENSITY_OPTIONS, setEventDensity, useEventDensity, type EventDensity } from '../transcript/eventLines.ts'
import { setMaskSensitive, useMaskSensitive } from '../privacy/setting.ts'
import { setOpenAtLastMessage, useOpenAtLastMessage } from '../transcript/openAtLast.ts'
import { setProactivePanels, useProactivePanels } from '../dock/proactive.ts'
import { useSharedPanelWidthEnabled } from '../dock/sharedWidth.ts'
import { setSharePanelWidth } from '../dock/store.ts'
import { PANEL_DURATION_DEFAULT_MS, PANEL_DURATION_MAX_MS, previewPanelDurationMs, setPanelDurationMs, usePanelDurationMs } from '../motion/panelDuration.ts'
import { AUTOSAVE_DEFAULT_MS, AUTOSAVE_MAX_MS, AUTOSAVE_MIN_MS, normalizeAutosaveDelay, setAutosaveDelayMs, setAutosaveEnabled, useAutosaveDelayMs, useAutosaveEnabled } from '../dock/autosave.ts'
import { Sheet, SheetClose, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetTitle } from '../kit/Sheet.tsx'
import { setDiffSettings, useDiffSettings, type DiffLayout } from '../dock/diffSettings.ts'
import {
  COLUMN_PERCENT_MAX, COLUMN_PERCENT_MIN, effectiveColumnWidth, isMessageColumnCustomized,
  previewMessageColumnPercent, restoreMessageColumnDefault, setMessageColumnPercent, setMessageLayout,
  useMessageColumnSetting, type MessageLayout,
} from '../transcript/columnWidth.ts'

const WINDOW_OPTIONS = [{ value: 'solid', label: 'Solid' }, { value: 'translucent', label: 'Translucent' }] as const
/** Windows 11: the system backdrop instead of a blur radius (Windows sets the strength); Acrylic keeps a numeric blur in the prefs. */
const DWM_OPTIONS = [{ value: 'mica', label: 'Mica' }, { value: 'acrylic', label: 'Acrylic' }, { value: 'clear', label: 'Clear' }] as const
const PREVIEW_MS = 100
/** Whether each variant's Advanced section is open: kept while the app runs, not saved. */
const advancedOpen: Partial<Record<ThemeVariant, boolean>> = {}

/** A slider's live value and its throttled preview: the label follows every move, the theme at most ten times a second. */
function useLiveValue(preview: (value: number) => void, commit: (value: number) => void, resetKey?: string) {
  const [live, setLive] = useState<number | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pending = useRef<number | null>(null)
  useEffect(() => {
    clearTimeout(timer.current)
    timer.current = undefined
    pending.current = null
    setLive(null)
  }, [resetKey])
  useEffect(() => () => clearTimeout(timer.current), [])
  return {
    live,
    onChange: (value: number) => {
      setLive(value)
      pending.current = value
      timer.current ??= setTimeout(() => { timer.current = undefined; if (pending.current !== null) preview(pending.current) }, PREVIEW_MS)
    },
    onCommit: (value: number) => {
      clearTimeout(timer.current)
      timer.current = undefined
      pending.current = null
      setLive(null)
      commit(value)
    },
  }
}

/** The disclosed rows rise in when a pointer turns Translucent on, without a blur; Reduce Motion shows them at once. */
function discloseTransform(): PaintTransformProps | undefined {
  const rise = enterTransform('section')
  if (REDUCED_MOTION || !rise || typeof rise.initial !== 'object' || !rise.animate) return undefined
  const { blur: _initial, ...initial } = rise.initial
  const { blur: _animate, ...animate } = rise.animate
  return { ...rise, initial, animate }
}

/** The Advanced row: a full-width button with a chevron, the name, and while closed a one-line summary. */
function AdvancedRow({ open, summary, label, testId, onToggle }: { open: boolean; summary: string; label: string; testId: string; onToggle: () => void }) {
  const t = useTheme()
  const hoverFill = raisedFill(useGlass(), t.hover, true)
  const focus = useFocusRing()
  const [hover, setHover] = useState(false)
  return <div testId={testId} role="button" tabIndex={0} aria-label={label} aria-expanded={open} onClick={onToggle}
    onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { focus.keyed(); onToggle() } }}
    onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
    onMouseDown={focus.handlers.onMouseDown} onFocus={focus.handlers.onFocus} onBlur={focus.handlers.onBlur}
    style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 20, height: 44, paddingLeft: 18, paddingRight: 18, cursor: 'pointer', backgroundColor: hover ? hoverFill : 'transparent', borderRadius: 0 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <Chevron open={open} size={12} color={t.iconSecondary} />
      <Label color={t.text} size={14} weight={500}>Advanced</Label>
    </div>
    {!open && <Label color={t.textSecondary} size={13}>{summary}</Label>}
    <FocusRing visible={focus.visible} radius={0} width={2} offset={-2} color={t.v('--ring')} />
  </div>
}

function WindowMaterialSection({ save }: { save: (apply: () => void) => void }) {
  const t = useTheme()
  const prefs = useAppearance()
  useThemeStudio()
  const a11y = useAccessibilityDisplay()
  const unavailable = useBlurUnavailable()
  const [variant, setVariant] = useState<ThemeVariant>(t.variant)
  useEffect(() => { setVariant(t.variant) }, [t.variant])
  const active = variant === t.variant
  const m = prefs.window[variant]
  const bg = getResolvedBackground(variant)
  const [disclose, setDisclose] = useState(false)
  const [openByVariant, setOpenByVariant] = useState<Partial<Record<ThemeVariant, boolean>>>(() => ({ ...advancedOpen }))
  const open = openByVariant[variant] ?? advancedOpen[variant] ?? false
  const Name = variant === 'dark' ? 'Dark' : 'Light'
  const lower = variant
  const patch = (next: Parameters<typeof setWindowMaterial>[1]) => save(() => setWindowMaterial(variant, next))
  const boost = useLiveValue((contrastBoost) => previewWindowMaterial(variant, { contrastBoost }), (contrastBoost) => patch({ contrastBoost }), variant)
  const shownBoost = boost.live ?? m.contrastBoost
  const sidebar = useLiveValue((value) => previewWindowMaterial(variant, { sidebarOpacity: value }), (value) => patch({ sidebarOpacity: value }), variant)
  const content = useLiveValue((value) => previewWindowMaterial(variant, { contentOpacity: value }), (value) => patch({ contentOpacity: value }), variant)
  const surface = useLiveValue((value) => previewWindowMaterial(variant, { surfaceOpacity: value }), (value) => patch({ surfaceOpacity: value }), variant)
  const blur = useLiveValue((value) => previewWindowMaterial(variant, { blur: value }), (value) => patch({ blur: value }), variant)
  const sidebarValue = sidebar.live ?? m.sidebarOpacity
  const contentValue = content.live ?? m.contentOpacity
  const surfaceValue = surface.live ?? m.surfaceOpacity ?? SURFACE_DEFAULT[variant]
  const blurValue = blur.live ?? m.blur
  // The Sidebar only switch follows the content slider live, from the value being previewed.
  const sidebarOnly = isSidebarOnly({ contentOpacity: contentValue })
  const rise = disclose ? discloseTransform() : undefined
  const translucent = m.material === 'translucent'
  const toggleAdvanced = () => {
    const next = !open
    advancedOpen[variant] = next
    setOpenByVariant((prev) => ({ ...prev, [variant]: next }))
  }
  const advanced = open ? discloseTransform() : undefined

  const osReason = active ? solidReason(a11y) : undefined
  const bgNote = !osReason && bg.kind !== 'none' && bg.scope === 'window' && !a11y.reduceTransparency && !a11y.increaseContrast
    ? 'Your active window background handles the backdrop while enabled.'
    : undefined
  const status = osReason ?? bgNote
  const titleAccessory = (
    <Segmented
      size="sm"
      testId="settings-window-variant"
      aria-label="Window material theme variant"
      options={[{ value: 'dark', label: 'Dark theme' }, { value: 'light', label: 'Light theme' }]}
      value={variant}
      onChange={(v) => { setDisclose(false); setVariant(v as ThemeVariant) }}
    />
  )
  const accessory = active
    ? <Label color={t.textSecondary} size={12} lineHeight={18}>In use now</Label>
    : <Button variant="secondary" size="sm" testId={`settings-use-${variant}`} onClick={() => save(() => setAppearance({ theme: variant }))}>{`Use ${variant} theme`}</Button>
  const dwm = m.clearBackdrop ? 'clear' : m.blur === null ? 'mica' : 'acrylic'
  const backdrop = DESKTOP_MATERIAL === 'dwm' ? DWM_OPTIONS.find((option) => option.value === dwm)!.label : `Blur ${m.blur === null ? 'Auto' : m.blur}`
  const summary = [`Contrast ${shownBoost}%`]
  if (translucent) {
    summary.push(`Sidebar ${sidebarValue}%`, `Content ${contentValue}%`)
    if (!sidebarOnly) summary.push(`Surface ${surfaceValue}%`)
    if (DESKTOP_MATERIAL === 'vibrancy' || DESKTOP_MATERIAL === 'dwm') summary.push(backdrop)
  }

  return <Section id="window-material" title="Window material" hideTitle titleAccessory={titleAccessory} accessory={accessory}>
    <Row title="Window" description={WINDOW_MATERIAL_DESCRIPTION} status={status}>
      <Segmented testId={`settings-window-${variant}`} aria-label={`${Name} theme window material`} options={WINDOW_OPTIONS} value={m.material} onChange={(material) => { setDisclose(true); patch({ material: material as typeof m.material }) }} />
    </Row>
    {translucent && <div key="sidebar" paintTransform={rise}><Row title="Sidebar only" description="Keep the conversation, settings and controls solid.">
      <Switch aria-label={`${Name} theme translucent sidebar only`} testId={`settings-sidebar-only-${variant}`} checked={sidebarOnly} onCheckedChange={(next) => patch({ sidebarOnly: next })} />
    </Row></div>}
    <AdvancedRow key="advanced" testId={`settings-advanced-${variant}`} open={open} summary={summary.join(' · ')} label={`${Name} theme advanced settings`} onToggle={toggleAdvanced} />
    {open && <div key="contrast" paintTransform={advanced}><Row title="Contrast" description="Above 100%, hints, icons and dividers get stronger.">
      <Button variant="ghost" size="sm" testId={`settings-contrast-reset-${variant}`} label={`Reset ${lower} theme contrast`} disabled={shownBoost === 0} onClick={() => boost.onCommit(0)}>Reset</Button>
      <Slider testId={`settings-contrast-${variant}`} aria-label={`${Name} theme contrast`} ariaValueText={shownBoost ? `${shownBoost} percent boost` : 'Default'} value={shownBoost} min={0} max={CONTRAST_MAX}
        valueLabel={`${shownBoost}%`} onChange={boost.onChange} onCommit={boost.onCommit} />
    </Row></div>}
    {translucent && open && <div key="sidebar-opacity" paintTransform={advanced}><Row title="Sidebar opacity" description="At 0%, the sidebar and window frame have no tint.">
      <Slider testId={`settings-sidebar-opacity-${variant}`} aria-label={`${Name} theme sidebar opacity`} ariaValueText={`${sidebarValue} percent`} value={sidebarValue} min={OPACITY_MIN} max={100} valueLabel={`${sidebarValue}%`} onChange={sidebar.onChange} onCommit={sidebar.onCommit} />
    </Row></div>}
    {translucent && open && <div key="content-opacity" paintTransform={advanced}><Row title="Content opacity" description="At 100%, the conversation and settings are solid.">
      <Slider testId={`settings-content-opacity-${variant}`} aria-label={`${Name} theme content opacity`} ariaValueText={`${contentValue} percent`} value={contentValue} min={OPACITY_MIN} max={100} valueLabel={`${contentValue}%`} onChange={content.onChange} onCommit={content.onCommit} />
    </Row></div>}
    {translucent && open && <div key="surface-opacity" paintTransform={advanced}><Row title="Surface opacity" description={sidebarOnly ? 'Set Content opacity below 100% to enable this.' : 'Adjust the tint on the composer, menus and cards.'}>
      <Slider testId={`settings-surface-opacity-${variant}`} aria-label={`${Name} theme surface opacity`} ariaValueText={`${surfaceValue} percent`} value={surfaceValue} min={OPACITY_MIN} max={100} valueLabel={`${surfaceValue}%`} disabled={sidebarOnly} onChange={surface.onChange} onCommit={surface.onCommit} />
    </Row></div>}
    {translucent && open && DESKTOP_MATERIAL === 'dwm' && <div key="backdrop" paintTransform={advanced}><Row title="Backdrop" description="Mica tints your wallpaper. Acrylic blurs and tints windows behind Koko. Clear removes both effects.">
      <Segmented testId={`settings-backdrop-${variant}`} aria-label={`${Name} theme window backdrop`} options={DWM_OPTIONS} value={dwm}
        onChange={(value) => patch(value === 'clear' ? { clearBackdrop: true } : { clearBackdrop: false, blur: value === 'mica' ? null : m.blur ?? VIBRANCY_EQUIVALENT_BLUR })} />
    </Row></div>}
    {translucent && open && BLUR_STRENGTH && <div key="blur" paintTransform={advanced}><Row title="Blur" description="How much your desktop is blurred behind the whole window. Auto uses the macOS material.">
      {m.blur !== null && <Button variant="secondary" size="sm" testId={`settings-blur-auto-${variant}`} label={`${Name} theme automatic blur`} onClick={() => patch({ blur: null })}>{active && unavailable ? 'Unavailable, use Auto' : 'Auto'}</Button>}
      <Slider testId={`settings-blur-${variant}`} aria-label={`${Name} theme blur`} ariaValueText={blurValue === null ? 'Automatic' : `${blurValue} points`} value={blurValue ?? VIBRANCY_EQUIVALENT_BLUR} min={BLUR_MIN} max={BLUR_MAX} muted={blurValue === null} valueLabel={blurValue === null ? 'Auto' : String(blurValue)} onChange={blur.onChange} onCommit={blur.onCommit} />
    </Row></div>}
    {translucent && open && <div key="reset" paintTransform={advanced} style={{ display: 'flex', justifyContent: 'flex-end', paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Button variant="ghost" size="sm" testId={`settings-reset-${variant}`} label={`Reset ${lower} theme window settings to defaults`} disabled={isAdvancedDefault(m, variant)} onClick={() => patch(advancedDefaults(m))}>Reset to defaults</Button>
    </div>}
  </Section>
}

/**
 * Interface size (#292): the whole window zooms, like a browser page (`shell/uiZoom.ts`). Eight detents; the steps whose
 * minimum window does not fit this display are dashed and out of reach. Applies on release or after a run of arrow keys;
 * the value label follows the thumb.
 */
function InterfaceSize() {
  const { zoom, display } = useUiZoom()
  const [live, setLive] = useState<number | null>(null)
  const index = Math.max(0, UI_ZOOM_STEPS.findIndex((step) => Math.abs(step - zoom) < 1e-6))
  const largest = availableSteps(display).length - 1
  const shown = live ?? index
  const tooSmall = largest < UI_ZOOM_STEPS.length - 1
  return <Section id="size" title="Size">
    <Row searchId="interface-size" title="Interface size" testId="settings-ui-zoom-row" customized={customizedProp(zoom, 1, setUiZoom)} description={`Scales text and controls in every Koko window ${osLabels().onThisComputer}.`} status={tooSmall ? 'Larger sizes don’t fit this display.' : undefined}>
      <Slider testId="settings-ui-zoom" aria-label="Interface size" ariaValueText={`${Math.round(UI_ZOOM_STEPS[shown] * 100)} percent`} value={index} min={0} max={UI_ZOOM_STEPS.length - 1} limit={largest} detents
        valueLabel={formatZoom(UI_ZOOM_STEPS[shown])} onChange={setLive} onCommit={(next) => { setLive(null); setUiZoom(UI_ZOOM_STEPS[next]) }} />
    </Row>
  </Section>
}

/**
 * Panel animation (#271): how long the sidebar, dock, and sheets take to open and close on this device
 * (`motion/panelDuration.ts`). The slider previews live; Preview opens a sheet at the shown value (the
 * sidebar itself is hidden while Settings is open). OS Reduce Motion always wins, and the row says so
 * while it is on.
 */
function PanelMotionSetting() {
  const t = useTheme()
  const ms = usePanelDurationMs()
  const a11y = useAccessibilityDisplay()
  const live = useLiveValue(previewPanelDurationMs, setPanelDurationMs)
  const shown = live.live ?? ms
  const [previewOpen, setPreviewOpen] = useState(false)
  return <Section id="motion" title="Motion">
    <Row searchId="panel-animation" title="Panel animation" testId="settings-panel-duration-row" customized={customizedProp(ms, PANEL_DURATION_DEFAULT_MS, setPanelDurationMs)} description="How long the sidebar, dock, and sheets take to open and close on this device. 0 is instant." status={a11y.reduceMotion ? 'Reduce Motion is on in system settings, so panels open instantly regardless.' : undefined}>
      <Button variant="ghost" size="sm" testId="settings-panel-duration-preview" onClick={() => setPreviewOpen(true)}>Preview</Button>
      <Slider testId="settings-panel-duration" aria-label="Panel animation duration" ariaValueText={shown === 0 ? 'Instant' : `${shown} milliseconds`} value={ms} min={0} max={PANEL_DURATION_MAX_MS}
        valueLabel={shown === 0 ? 'Instant' : `${shown} ms`} onChange={live.onChange} onCommit={live.onCommit} />
    </Row>
    <Sheet open={previewOpen} onOpenChange={setPreviewOpen} testId="settings-panel-duration-sheet">
      <SheetHeader>
        <SheetTitle>Panel animation</SheetTitle>
        <SheetDescription>{shown === 0 ? 'Panels open instantly, with no transition.' : `Panels open and close in about ${shown} milliseconds.`}</SheetDescription>
      </SheetHeader>
      <SheetPanel>
        <Label color={t.textSecondary} size={14} lineHeight={21}>{a11y.reduceMotion ? 'Reduce Motion is on, so this sheet only faded. The sidebar and dock open instantly.' : shown === 0 ? 'This sheet appeared at once. The sidebar and dock do the same.' : 'This sheet slid in at the current setting. The sidebar and dock follow the same duration.'}</Label>
      </SheetPanel>
      <SheetFooter>
        <SheetClose testId="settings-panel-duration-sheet-close">Done</SheetClose>
      </SheetFooter>
    </Sheet>
  </Section>
}

const DENSITY_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'hide-successful', label: 'Hide successful' },
  { value: 'hide-all', label: 'Hide all' },
  { value: 'minimal', label: 'Minimal' },
] as const
const DENSITY_DESCRIPTIONS: Record<TranscriptDensity, string> = {
  all: 'Every tool call shows in the transcript.',
  'hide-successful': 'A tool call shows while it runs and stays only if it fails.',
  'hide-all': 'Tool calls stay out of the transcript; failures still appear.',
  minimal: 'Only your prompt and the final reply carry the turn; failures still appear.',
}

/** Transcript density (`transcript/density.ts`): how much tool activity a transcript shows, on this device. */
function TranscriptDensitySetting() {
  const density = useTranscriptDensity()
  const eventDensity = useEventDensity()
  return <Section id="transcript" title="Transcript">
    <Row searchId="tool-calls-density" title="Tool calls" testId="settings-transcript-density-row" customized={customizedProp(density, 'all' as TranscriptDensity, setTranscriptDensity)} description={`${DENSITY_DESCRIPTIONS[density]} Approvals, questions, and errors always show, and Find reveals hidden content.`}>
      <Segmented testId="settings-transcript-density" aria-label="Transcript tool calls" options={DENSITY_OPTIONS} value={density} onChange={(value) => setTranscriptDensity(value as TranscriptDensity)} />
    </Row>
    <Row searchId="event-lines" title="Event lines" testId="settings-event-lines-row" customized={customizedProp(eventDensity, 'all' as EventDensity, setEventDensity)} description={EVENT_DENSITY_DESCRIPTIONS[eventDensity]}>
      <Segmented testId="settings-event-lines" aria-label="Event lines" options={EVENT_DENSITY_OPTIONS} value={eventDensity} onChange={(value) => setEventDensity(value as EventDensity)} />
    </Row>
    <OwnBubbleColorRow />
  </Section>
}


/** Masking for sharing or recording (`privacy/setting.ts`): display-only, with its limits stated here. */
function PrivacySection() {
  const masking = useMaskSensitive()
  return <Section id="privacy" title="Privacy">
    <Row searchId="mask-sensitive" title="Mask sensitive details" testId="settings-mask-sensitive-row" customized={customizedProp(masking, false, setMaskSensitive)} description="Hide detected keys, tokens, emails, and pairing codes in drafts, replies, and settings while you share or record your screen, and hide pairing details and paired-device names. Stored, sent, and copied text is unchanged. Detection can miss secrets, and images, terminals, embedded browsers, and mobile are not covered.">
      <Switch aria-label="Mask sensitive details" testId="settings-mask-sensitive" checked={masking} onCheckedChange={setMaskSensitive} />
    </Row>
  </Section>
}

/** Reading preferences: message column width, math typesetting, and initial scroll position. */
function MathSection() {
  const mathOn = useMathEnabled()
  const openAtLast = useOpenAtLastMessage()
  return <Section id="reading" title="Reading">
    <MessageColumnRows />
    <Row searchId="typeset-math" title="Typeset math" testId="settings-math-row" customized={customizedProp(mathOn, true, setMathEnabled)} description="Render formulas in replies and Markdown previews as math. Off shows the TeX source as plain text.">
      <Switch aria-label="Typeset math" testId="settings-math" checked={mathOn} onCheckedChange={setMathEnabled} />
    </Row>
    <Row searchId="open-last-message" title="Open at your last message" testId="settings-open-at-last-row" customized={customizedProp(openAtLast, false, setOpenAtLastMessage)} description="Open a thread at your last message so a long reply reads from its start. A place you scrolled to still wins, and short replies open at the end.">
      <Switch aria-label="Open at your last message" testId="settings-open-at-last" checked={openAtLast} onCheckedChange={setOpenAtLastMessage} />
    </Row>
  </Section>
}

/** Message column width: Standard is the existing column; Wide scales it with a slider that previews live
 * (miniature and the real column) and only saves on release. Escape, blur, or leaving the slider without
 * releasing restores the saved width because the preview is never written. */
function MessageColumnRows() {
  const t = useTheme()
  const c = useControls()
  const { setting, previewPercent } = useMessageColumnSetting()
  const shown = previewPercent ?? setting.percent
  const customized = isMessageColumnCustomized(setting)
  const previewWidth = effectiveColumnWidth(setting, previewPercent)
  const miniature = Math.round((previewWidth / (736 * COLUMN_PERCENT_MAX / 100)) * 100)
  return <>
    <Row title="Message column" description="How wide messages and the composer run on a large window, without resizing text or chrome.">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: 76, flexShrink: 0 }}>
        {customized && <div testId="settings-message-column-customized" style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.accentFg, flexShrink: 0 }} />}
        {customized && <Button variant="ghost" size="sm" testId="settings-message-column-restore" label="Restore message column to its default" onClick={() => restoreMessageColumnDefault()}>Restore</Button>}
      </div>
      <Segmented testId="settings-message-column-layout" aria-label="Message column layout" options={[{ value: 'standard', label: 'Standard' }, { value: 'wide', label: 'Wide' }]} value={setting.layout} onChange={(value) => setMessageLayout(value as MessageLayout)} />
    </Row>
    {setting.layout === 'wide' && <Row title="Column width" description="Drag to preview the column at this width. It saves when you let go; Escape restores the saved width.">
      <div testId="settings-message-column-preview" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3, width: 120, flexShrink: 0, pointerEvents: 'none' }}>
        {[92, 100, 64].map((fill, i) => <div key={i} style={{ height: 4, borderRadius: 2, backgroundColor: i === 1 ? c.accentFg : t.textSecondary, opacity: i === 1 ? 0.9 : 0.45, width: `${Math.round(miniature * fill / 100)}%` }} />)}
      </div>
      <div onKeyDown={(e) => { if (e.key === 'escape') previewMessageColumnPercent(null) }} onBlur={() => previewMessageColumnPercent(null)}>
        <Slider testId="settings-message-column-width" aria-label="Message column width" ariaValueText={`${shown} percent`} value={setting.percent} min={COLUMN_PERCENT_MIN} max={COLUMN_PERCENT_MAX}
          valueLabel={`${shown}%`} onChange={(value) => previewMessageColumnPercent(value)} onCommit={(value) => setMessageColumnPercent(value)} onCancel={() => previewMessageColumnPercent(null)} />
      </div>
    </Row>}
  </>
}

/** Proactive panels (#262, `dock/proactive.ts`): off by default; on, a finished turn's diff or pull request and a new subagent's
 *  Agents panel open by themselves, and a closed one stays closed until something new arrives. */
function PanelsSection() {
  const on = useProactivePanels()
  const shareWidth = useSharedPanelWidthEnabled()
  return <Section id="panels" title="Panels">
    <Row searchId="open-panels" title="Open panels as work finishes" testId="settings-proactive-panels-row" customized={customizedProp(on, false, setProactivePanels)} description="Adds a turn’s changes or its pull request as a tab beside the chat, and opens Agents when a subagent starts. Close one and it stays closed until something new arrives. The composer keeps focus.">
      <Switch aria-label="Open panels as work finishes" testId="settings-proactive-panels" checked={on} onCheckedChange={setProactivePanels} />
    </Row>
    <Row searchId="shared-panel-width" title="Share panel width across threads" testId="settings-shared-panel-width-row" customized={customizedProp(shareWidth, false, setSharePanelWidth)} description="One right-panel width for every thread and window. Off, each thread keeps its own width; turning it back on reuses the shared width.">
      <Switch aria-label="Share panel width across threads" testId="settings-shared-panel-width" checked={shareWidth} onCheckedChange={setSharePanelWidth} />
    </Row>
  </Section>
}

/** File-editor autosave (#336, `dock/autosave.ts`): off by default; on, a file saves after typing pauses for the delay. */
function EditorSection() {
  const on = useAutosaveEnabled()
  const ms = useAutosaveDelayMs()
  const live = useLiveValue(() => {}, setAutosaveDelayMs)
  const shown = normalizeAutosaveDelay(live.live ?? ms)
  const seconds = (value: number) => `${value / 1000}`.replace(/\.0$/, '')
  return <Section id="editor" title="Editor">
    <Row searchId="autosave" title="Autosave" testId="settings-autosave-row" customized={customizedProp(on, false, setAutosaveEnabled)} description="Save a file after you stop typing, on this device. A file that changed on disk is never overwritten.">
      <Switch aria-label="Autosave" testId="settings-autosave" checked={on} onCheckedChange={setAutosaveEnabled} />
    </Row>
    <Row searchId="autosave-delay" title="Delay" testId="settings-autosave-delay-row" dimmed={!on} customized={customizedProp(ms, AUTOSAVE_DEFAULT_MS, setAutosaveDelayMs)} description="How long typing must pause before autosave writes.">
      <Slider testId="settings-autosave-delay" aria-label="Autosave delay" ariaValueText={`${seconds(shown)} seconds`} value={ms} min={AUTOSAVE_MIN_MS} max={AUTOSAVE_MAX_MS}
        valueLabel={`${seconds(shown)} s`} disabled={!on} onChange={live.onChange} onCommit={live.onCommit} />
    </Row>
  </Section>
}

/** Default diff layout (#287): for threads without their own remembered layout, on this device. */
function DiffSection() {
  const settings = useDiffSettings()
  return <Section id="diffs" title="Diffs">
    <Row searchId="diff-layout" title="Default layout" testId="settings-diff-layout-row" customized={customizedProp(settings.layout, 'unified' as DiffLayout, (layout) => setDiffSettings({ layout }))} description="How diffs open in a thread that has no layout of its own. Picking a layout inside a thread remembers it for that thread only.">
      <Segmented testId="settings-diff-layout" aria-label="Default diff layout" options={[{ value: 'unified', label: 'Unified' }, { value: 'split', label: 'Side by side' }]} value={settings.layout} onChange={(value) => setDiffSettings({ layout: value as DiffLayout })} />
    </Row>
  </Section>
}

export function Appearance({ page = 'theme' }: { page?: AppearancePage } = {}) {
  const t = useTheme()
  const c = useControls()
  const prefs = useAppearance()
  useThemeStudio()
  const [error, setError] = useState('')
  // `apply` is a `setAppearance` / `setWindowMaterial` call; both throw when the file cannot be written.
  const run = (apply: () => void) => { try { apply(); setError('') } catch (e) { setError(problemSentence(e, { action: 'save the appearance' })) } }
  const save = (patch: Parameters<typeof setAppearance>[0]) => run(() => setAppearance(patch))

  const errorLine = error && <PageBlock><Label color={t.red}>{error}</Label></PageBlock>
  const errorAnnouncer = <div testId="appearance-error-announcer" role="status" aria-live="polite" aria-label={appearanceErrorSpoken(error)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  const interfacePage = <>
    <IconSetPicker />
    <InterfaceSize />
    <PanelMotionSetting />
    <PrivacySection />
  </>
  const workspacePage = <>
    <ComposerStyle onSelect={value => run(() => setComposerShape(value))} />
    <TranscriptDensitySetting />
    <MathSection />
    <PanelsSection />
    <EditorSection />
    <DiffSection />
  </>

  if (page === 'background') return <BackgroundSettings />
  if (page === 'interface') return interfacePage
  if (page === 'workspace') return <>{errorAnnouncer}{workspacePage}{errorLine}</>

  const lightSeed = getResolvedThemeDef('light').seed
  const darkSeed = getResolvedThemeDef('dark').seed
  const lightSidebar = mixHexColors(lightSeed.surface, '#000000', 0.06)
  const darkSidebar = mixHexColors(darkSeed.surface, '#ffffff', 0.06)

  const themePage = <>
    {errorAnnouncer}
    <SectionHeading id="theme" title="Theme" />
    <PageBlock><div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingBottom: 22 }}>
      <div style={{ display: 'flex', gap: 12 }}>{(['light', 'dark', 'system'] as const).map((value) => {
        const selected = prefs.theme === value
        const seed = value === 'dark' ? darkSeed : lightSeed
        const sidebarBg = value === 'dark' ? darkSidebar : lightSidebar
        const barInk = value === 'system' ? darkSeed.ink : seed.ink
        return <div key={value} testId={`settings-theme-${value}`} role="button" tabIndex={0} aria-label={`${value} theme`} aria-pressed={selected} onClick={() => save({ theme: value })} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') save({ theme: value }) }} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0, cursor: 'pointer' }}>
          <div style={{ display: 'flex', pointerEvents: 'none', height: 64, overflow: 'hidden', borderWidth: selected ? 1.5 : 1, borderColor: selected ? c.accent : t.border, ...(selected ? { boxShadow: { offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 2, color: c.acc(0.28) } } : {}), borderRadius: 10, ...(value === 'system' ? { background: { type: 'linear-gradient' as const, angle: 102, stops: [{ color: lightSeed.surface, position: 0.282 }, { color: darkSeed.surface, position: 0.285 }] } } : { backgroundColor: seed.surface }) }}>
            <div style={{ display: 'flex', flexDirection: 'column', pointerEvents: 'none', width: '28%', padding: 8, gap: 6, backgroundColor: value === 'system' ? 'transparent' : sidebarBg, ...(value === 'system' ? {} : { borderRightWidth: 1, borderColor: mixHexColors(seed.surface, seed.ink, 0.14) }) }}>
              <div style={{ pointerEvents: 'none', width: '68%', height: 4, borderRadius: 2, backgroundColor: seed.accent }} />
              <div style={{ pointerEvents: 'none', width: '85%', height: 3, borderRadius: 2, backgroundColor: value === 'system' ? lightSeed.ink : seed.ink, opacity: 0.3 }} />
              <div style={{ pointerEvents: 'none', width: '62%', height: 3, borderRadius: 2, backgroundColor: value === 'system' ? lightSeed.ink : seed.ink, opacity: 0.2 }} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', pointerEvents: 'none', flexGrow: 1, padding: 8, paddingLeft: value === 'system' ? 14 : 8 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <div style={{ width: '54%', height: 4, borderRadius: 2, backgroundColor: barInk, opacity: 0.65 }} />
                <div style={{ width: '80%', height: 3, borderRadius: 2, backgroundColor: barInk, opacity: 0.28 }} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <div style={{ flexGrow: 1, height: 14, borderWidth: 1, borderColor: barInk, borderRadius: 4, opacity: 0.16 }} />
                <div style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: value === 'system' ? darkSeed.accent : seed.accent, flexShrink: 0 }} />
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', pointerEvents: 'none', gap: 6, paddingTop: 8, alignItems: 'center' }}>
            <Icon source={value === 'system' ? N.laptop : value === 'dark' ? N.moon : N.sun} size={14} color={selected ? c.accentFg : t.text} />
            <Label color={selected ? c.accentFg : t.text} size={12} weight={selected ? 600 : 500}>{value[0].toUpperCase() + value.slice(1)}</Label>
          </div>
        </div>
      })}</div>
      <Label color={t.textSecondary} size={12} lineHeight={18}>System follows your device’s light and dark appearance.</Label>
    </div></PageBlock>
    <WindowMaterialSection save={run} />
    {errorLine}
    <ThemePicker />
  </>

  if (page !== 'all') return themePage
  return <>
    {themePage}
    <BackgroundSettings />
    {interfacePage}
    {workspacePage}
  </>
}

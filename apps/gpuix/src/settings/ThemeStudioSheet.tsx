// Theme Studio sheet: create/edit custom themes with live window preview,
// WCAG readability indicator, wallpaper palette matching, and multi-format import.
import { useGpuix } from '@gpuix/react'
import { readFileSync } from 'node:fs'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { problemSentence } from '../problems/sentence.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Sheet, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetTitle } from '../kit/Sheet.tsx'
import { Slider } from '../kit/Slider.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { useControls } from '../kit/controls.ts'
import { writeClipboardText } from '../platform/os.ts'
import type { ChromeTheme, ThemeVariant } from '../shared/lib/kit/theme/theme.logic.ts'
import { toast } from '../shell/toasts.tsx'
import {
  formatContrastLabel,
  mixHexColors,
  themeSlug,
  wcagContrast,
  type KokoThemeDefinition,
  themeContrastWarnings,
} from '../theme/catalog.ts'
import {
  extractThemeFromGradient,
  extractThemeFromImageFile,
  extractThemeFromLivePreset,
} from '../theme/extractPalette.ts'
import { exportThemeShareString, importThemeFromText, type ImportFormat } from '../theme/importExport.ts'
import {
  deleteCustomTheme,
  getResolvedBackground,
  saveCustomTheme,
  setBackground,
  setPreviewTheme,
} from '../theme/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { ColorField } from './ColorField.tsx'
import { themeStudioSpoken } from './themeStudioSpoken.ts'

export type StudioMode =
  | { kind: 'edit'; initial: KokoThemeDefinition; isNew: boolean }
  | { kind: 'import' }

type StudioHostState = { mode: StudioMode | null; session: number }
let studioState: StudioHostState = { mode: null, session: 0 }
const studioListeners = new Set<() => void>()
const emitStudio = () => { for (const listener of studioListeners) listener() }
const subscribeStudio = (listener: () => void) => {
  studioListeners.add(listener)
  return () => { studioListeners.delete(listener) }
}

/** Open the Theme Studio sheet hosted outside Settings' virtual-list. */
export function openThemeStudio(mode: StudioMode) {
  studioState = { mode, session: studioState.session + 1 }
  emitStudio()
}

export function closeThemeStudio() {
  if (studioState.mode === null) return
  studioState = { ...studioState, mode: null }
  emitStudio()
}

/** Renders ThemeStudioSheet as a sibling outside Settings' scrolling virtual-list. */
export function ThemeStudioSheetHost() {
  const state = useSyncExternalStore(subscribeStudio, () => studioState)
  useEffect(() => () => closeThemeStudio(), [])
  return <ThemeStudioSheet mode={state.mode} session={state.session} onClose={closeThemeStudio} />
}

function MiniPreview({ def }: { def: KokoThemeDefinition }) {
  const { surface, ink, accent, semanticColors } = def.seed
  const sidebar = mixHexColors(surface, def.variant === 'dark' ? '#ffffff' : '#000000', 0.05)
  const card = mixHexColors(surface, def.variant === 'dark' ? '#ffffff' : '#000000', 0.09)
  return (
    <div
      style={{
        display: 'flex',
        height: 88,
        borderRadius: 10,
        overflow: 'hidden',
        borderWidth: 1,
        borderColor: mixHexColors(surface, ink, 0.16),
        backgroundColor: surface,
      }}
    >
      <div style={{ width: '28%', backgroundColor: sidebar, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ height: 5, width: '72%', borderRadius: 3, backgroundColor: accent }} />
        <div style={{ height: 4, width: '88%', borderRadius: 2, backgroundColor: ink, opacity: 0.35 }} />
        <div style={{ height: 4, width: '64%', borderRadius: 2, backgroundColor: ink, opacity: 0.25 }} />
      </div>
      <div style={{ flexGrow: 1, padding: 12, display: 'flex', flexDirection: 'column', gap: 7 }}>
        <div style={{ height: 6, width: '52%', borderRadius: 3, backgroundColor: ink, opacity: 0.85 }} />
        <div style={{ height: 4, width: '82%', borderRadius: 2, backgroundColor: ink, opacity: 0.45 }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
          <div style={{ height: 18, width: 52, borderRadius: 5, backgroundColor: accent }} />
          <div style={{ height: 18, width: 34, borderRadius: 5, backgroundColor: card }} />
          <div style={{ height: 6, width: 16, borderRadius: 3, backgroundColor: semanticColors.diffAdded }} />
          <div style={{ height: 6, width: 16, borderRadius: 3, backgroundColor: semanticColors.diffRemoved }} />
        </div>
      </div>
    </div>
  )
}

export function ThemeStudioSheet({
  mode,
  session = 0,
  onClose,
}: {
  mode: StudioMode | null
  session?: number
  onClose: () => void
}) {
  const lastModeRef = useRef<StudioMode | null>(null)
  if (mode !== null) lastModeRef.current = mode
  const shown = mode ?? lastModeRef.current
  return (
    <Sheet
      open={mode !== null}
      onOpenChange={(open) => { if (!open) onClose() }}
      width={480}
      testId="theme-studio-sheet"
    >
      {shown?.kind === 'edit' && <EditBody key={session} initial={shown.initial} isNew={shown.isNew} active={mode !== null} onClose={onClose} />}
      {shown?.kind === 'import' && <ImportBody key={session} onClose={onClose} />}
    </Sheet>
  )
}

function EditBody({ initial, isNew, active, onClose }: { initial: KokoThemeDefinition; isNew: boolean; active: boolean; onClose: () => void }) {
  const t = useTheme()
  const c = useControls()
  const [name, setName] = useState(isNew ? `${initial.name} Custom` : initial.name)
  const [variant, setVariant] = useState<ThemeVariant>(initial.variant)
  const [seed, setSeed] = useState<ChromeTheme>({
    ...initial.seed,
    fonts: { ...initial.seed.fonts },
    semanticColors: { ...initial.seed.semanticColors },
  })
  const [error, setError] = useState('')

  const draft: KokoThemeDefinition = {
    id: isNew ? themeSlug(name) : initial.id,
    name: name.trim() || 'Custom theme',
    variant,
    category: 'custom',
    builtin: false,
    seed,
    ...(initial.description ? { description: initial.description } : {}),
    ...(initial.syntax ? { syntax: initial.syntax } : {}),
    ...(isNew ? {} : { customFile: initial.customFile }),
  }

  // Preview edits live on the active window; revert cleanly when closed without saving.
  useEffect(() => {
    if (!active) {
      setPreviewTheme(variant, null)
      return
    }
    setPreviewTheme(variant, draft)
    return () => setPreviewTheme(variant, null)
  }, [active, variant, seed.surface, seed.ink, seed.accent, seed.contrast, seed.semanticColors.diffAdded, seed.semanticColors.diffRemoved, seed.semanticColors.skill, name])

  const ratio = wcagContrast(seed.ink, seed.surface)
  const contrastColor = ratio >= 4.5 ? t.green : t.warning

  const patchSeed = (patch: Partial<ChromeTheme>) => setSeed((prev) => ({ ...prev, ...patch }))
  const patchSemantic = (patch: Partial<ChromeTheme['semanticColors']>) =>
    setSeed((prev) => ({ ...prev, semanticColors: { ...prev.semanticColors, ...patch } }))

  const activeBg = getResolvedBackground(variant)
  const canMatchBg = activeBg.kind !== 'none'

  const matchBackground = () => {
    let extracted = null
    if (activeBg.kind === 'gradient') extracted = extractThemeFromGradient(activeBg.gradient, variant)
    else if (activeBg.kind === 'live') extracted = extractThemeFromLivePreset(activeBg.live.preset, variant)
    else if (activeBg.kind === 'image' && activeBg.image) extracted = extractThemeFromImageFile(activeBg.image.path, variant)
    if (!extracted) {
      setError('Could not read colors from this background format. PNG and SVG images work automatically.')
      return
    }
    setError('')
    setSeed((prev) => ({ ...prev, ...extracted }))
  }

  const copyCode = async () => {
    try {
      await writeClipboardText(exportThemeShareString(draft, activeBg.kind !== 'none' ? activeBg : undefined))
      toast.success('Theme share code copied.')
    } catch {
      setError('Could not copy to the clipboard.')
    }
  }

  const save = () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setError('Give your theme a name first.')
      return
    }
    try {
      saveCustomTheme({ ...draft, name: trimmed }, true)
      toast.success(`${trimmed} saved and applied.`)
      onClose()
    } catch {
      setError('Could not save the theme file.')
    }
  }

  const remove = () => {
    deleteCustomTheme(initial.id, initial.variant)
    toast.success(`${initial.name} deleted.`)
    onClose()
  }

  return (
    <>
      <div testId="theme-studio-announcer" role="status" aria-live="polite" aria-label={themeStudioSpoken(error)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <SheetHeader>
        <SheetTitle>{isNew ? 'Create custom theme' : `Edit ${initial.name}`}</SheetTitle>
        <SheetDescription>Changes preview live on this window until you save or cancel.</SheetDescription>
      </SheetHeader>
      <SheetPanel>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <MiniPreview def={draft} />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <Label color={t.text} size={13} weight={500}>Name</Label>
            <TextField
              testId="theme-studio-name"
              label="Theme name"
              value={name}
              onChange={setName}
              placeholder="My Koko theme"
              width={240}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <Label color={t.text} size={13} weight={500}>Base mode</Label>
            <Segmented
              testId="theme-studio-variant"
              aria-label="Base mode"
              options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]}
              value={variant}
              onChange={(v) => {
                setPreviewTheme(variant, null)
                setVariant(v as ThemeVariant)
              }}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 4, borderTopWidth: 1, borderColor: t.borderLight }}>
            <Label color={contrastColor} size={12}>{`Text contrast: ${formatContrastLabel(ratio)}`}</Label>
            <div style={{ display: 'flex', gap: 6 }}>
              {canMatchBg && (
                <Button variant="ghost" size="sm" testId="theme-studio-match-bg" onClick={matchBackground}>
                  Match background
                </Button>
              )}
              <Button variant="ghost" size="sm" testId="theme-studio-copy-code" onClick={() => void copyCode()}>
                Copy code
              </Button>
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <ColorField testId="theme-color-surface" label="Background" value={seed.surface} onChange={(surface) => patchSeed({ surface })} />
            <ColorField testId="theme-color-ink" label="Text" value={seed.ink} onChange={(ink) => patchSeed({ ink })} />
            <ColorField testId="theme-color-accent" label="Accent" value={seed.accent} onChange={(accent) => patchSeed({ accent })} />
            <ColorField testId="theme-color-added" label="Added / Diff +" value={seed.semanticColors.diffAdded} onChange={(diffAdded) => patchSemantic({ diffAdded })} />
            <ColorField testId="theme-color-removed" label="Removed / Diff -" value={seed.semanticColors.diffRemoved} onChange={(diffRemoved) => patchSemantic({ diffRemoved })} />
            <ColorField testId="theme-color-skill" label="Highlight" value={seed.semanticColors.skill} onChange={(skill) => patchSemantic({ skill })} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingTop: 6, borderTopWidth: 1, borderColor: t.borderLight }}>
            <Label color={t.text} size={13} weight={500}>Contrast</Label>
            <Slider
              aria-label="Theme contrast"
              ariaValueText={`${seed.contrast} percent`}
              value={seed.contrast}
              min={0}
              max={100}
              valueLabel={`${seed.contrast}%`}
              onChange={(contrast) => patchSeed({ contrast })}
              onCommit={(contrast) => patchSeed({ contrast })}
            />
          </div>
          {error && <Label color={c.danger} size={12}>{error}</Label>}
        </div>
      </SheetPanel>
      <SheetFooter>
        {!isNew && (
          <div style={{ display: 'flex', flexGrow: 1 }}>
            <Button variant="ghost" danger size="md" testId="theme-studio-delete" onClick={remove}>
              Delete
            </Button>
          </div>
        )}
        <Button variant="secondary" size="md" testId="theme-studio-cancel" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" size="md" testId="theme-studio-save" onClick={save}>
          Save theme
        </Button>
      </SheetFooter>
    </>
  )
}

const FORMAT_LABEL: Record<ImportFormat, string> = { koko: 'Koko', codex: 'Codex', vscode: 'VS Code', zed: 'Zed', ghostty: 'Ghostty', base16: 'Base16' }

function ImportBody({ onClose }: { onClose: () => void }) {
  const t = useTheme()
  const c = useControls()
  const { renderer } = useGpuix()
  const [raw, setRaw] = useState('')
  // Null until the person edits it: the detected name shows as the field value in primary text, not as a muted placeholder.
  const [customName, setCustomName] = useState<string | null>(null)
  const [error, setError] = useState('')

  // Parsed once per edit: a failure also logs its detail.
  const { parsed, parseErr } = useMemo(() => {
    try {
      return { parsed: raw.trim() ? importThemeFromText(raw) : null, parseErr: '' }
    } catch (e) {
      return { parsed: null, parseErr: problemSentence(e, { action: 'read this theme' }) }
    }
  }, [raw])

  const pickFile = async () => {
    const paths = await renderer?.promptForPaths?.({ files: true, multiple: false, prompt: 'Choose theme file' })
    const filePath = paths?.[0]
    if (!filePath) return
    try {
      const content = readFileSync(filePath, 'utf8')
      setRaw(content)
      setError('')
    } catch {
      setError('Could not read the selected file.')
    }
  }

  const commit = () => {
    if (!parsed) {
      setError(parseErr || 'Paste a valid theme first.')
      return
    }
    const finalName = customName?.trim() || parsed.theme.name
    // Keep the imported id when the name is unchanged, so re-importing a share code updates the same
    // theme instead of forking it under a slug of its name. A rename gets a fresh id from the new name.
    const finalId = finalName === parsed.theme.name ? parsed.theme.id : themeSlug(finalName)
    saveCustomTheme({ ...parsed.theme, name: finalName, id: finalId }, true)
    if (parsed.background) setBackground(parsed.theme.variant, parsed.background)
    toast.success(`${finalName} imported and applied.`)
    onClose()
  }

  const warnings = parsed ? themeContrastWarnings(parsed.theme.seed) : []
  const detected = parsed ? `Detected ${FORMAT_LABEL[parsed.format]} ${parsed.theme.variant} theme${parsed.background ? ' with background' : ''}` : ''
  return (
    <>
      <div testId="theme-import-announcer" role="status" aria-live="polite" aria-label={themeStudioSpoken(error || parseErr, detected)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <SheetHeader>
        <SheetTitle>Import theme</SheetTitle>
        <SheetDescription>Supports Koko codes, Codex codes, VS Code JSON, Zed JSON, Ghostty, and Base16.</SheetDescription>
      </SheetHeader>
      <SheetPanel>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button variant="secondary" size="sm" testId="theme-import-file" onClick={() => void pickFile()}>
              Choose file…
            </Button>
          </div>
          <TextArea
            testId="theme-import-text"
            label="Theme source"
            value={raw}
            onChange={(value) => { setRaw(value); setError('') }}
            placeholder="Paste koko-theme-v1:..., codex-theme-v1:..., VS Code JSON, Zed JSON, or Ghostty config"
            minRows={6}
            maxRows={12}
          />
          {parsed && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <Label color={t.textSecondary} size={12}>{detected}</Label>
              <MiniPreview def={{ ...parsed.theme, name: customName?.trim() || parsed.theme.name }} />
              {warnings.length > 0 && <div testId="theme-import-contrast" role="status" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <Label color={t.warning} size={12} weight={500}>{warnings.length === 1 ? 'One color is hard to read on this background' : `${warnings.length} colors are hard to read on this background`}</Label>
                {warnings.map(w => <Label key={w.token} color={t.textSecondary} size={12}>{`${w.token}: ${w.ratio}:1, needs ${w.minimum}:1`}</Label>)}
              </div>}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <Label color={t.text} size={13} weight={500}>Name</Label>
                <TextField
                  testId="theme-import-name"
                  label="Imported theme name"
                  value={customName ?? parsed.theme.name}
                  onChange={setCustomName}
                  placeholder={parsed.theme.name}
                  width={240}
                />
              </div>
            </div>
          )}
          {(error || parseErr) && <Label color={c.danger} size={12}>{error || parseErr}</Label>}
        </div>
      </SheetPanel>
      <SheetFooter>
        <Button variant="secondary" size="md" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" size="md" testId="theme-import-submit" disabled={!parsed} onClick={commit}>
          Import theme
        </Button>
      </SheetFooter>
    </>
  )
}

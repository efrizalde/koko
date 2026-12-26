// Settings › Appearance › Color theme: browse signature Koko, editor, minimal,
// and custom themes separately for Dark and Light modes, customize any preset,
// or import/export share codes and editor theme files.
import { useEffect, useState } from 'react'
import { glyph } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { useControls } from '../kit/controls.ts'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { writeClipboardText } from '../platform/os.ts'
import type { ThemeVariant } from '../shared/lib/kit/theme/theme.logic.ts'
import { toast } from '../shell/toasts.tsx'
import {
  THEME_CATEGORIES,
  listThemesForVariant,
  mixHexColors,
  type KokoThemeDefinition,
  type ThemeCategory,
} from '../theme/catalog.ts'
import { exportThemeShareString } from '../theme/importExport.ts'
import {
  deleteCustomTheme,
  getResolvedBackground,
  selectTheme,
  useThemeStudio,
} from '../theme/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { PageBlock, SectionHeading } from './controls.tsx'
import { themePickerSpoken } from './themePickerSpoken.ts'
import { openThemeStudio } from './ThemeStudioSheet.tsx'

const IMPORT_ICON = glyph('upload-01')

function ThemeCard({
  def,
  selected,
  onSelect,
}: {
  def: KokoThemeDefinition
  selected: boolean
  onSelect: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const { surface, ink, accent, semanticColors } = def.seed
  const sidebar = mixHexColors(surface, def.variant === 'dark' ? '#ffffff' : '#000000', 0.06)
  const border = selected ? c.accent : t.border

  return (
    <div
      testId={`theme-card-${def.variant}-${def.id}`}
      role="button"
      tabIndex={0}
      aria-label={`${def.name} ${def.variant} theme`}
      aria-pressed={selected}
      onClick={onSelect}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onSelect() }}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: 8,
        borderRadius: 10,
        borderWidth: selected ? 1.5 : 1,
        borderColor: border,
        backgroundColor: selected ? c.acc(def.variant === 'dark' ? 0.06 : 0.04) : c.ink(0.02),
        cursor: 'pointer',
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          height: 44,
          borderRadius: 6,
          overflow: 'hidden',
          borderWidth: 1,
          borderColor: mixHexColors(surface, ink, 0.16),
          backgroundColor: surface,
          pointerEvents: 'none',
        }}
      >
        <div style={{ width: '28%', backgroundColor: sidebar, padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ height: 4, width: '72%', borderRadius: 2, backgroundColor: accent }} />
          <div style={{ height: 3, width: '85%', borderRadius: 2, backgroundColor: ink, opacity: 0.35 }} />
          <div style={{ height: 3, width: '60%', borderRadius: 2, backgroundColor: ink, opacity: 0.2 }} />
        </div>
        <div style={{ flexGrow: 1, padding: 7, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div style={{ height: 4, width: '60%', borderRadius: 2, backgroundColor: ink, opacity: 0.85 }} />
            <div style={{ height: 3, width: '80%', borderRadius: 2, backgroundColor: ink, opacity: 0.35 }} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <div style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: accent }} />
            <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: semanticColors.diffAdded }} />
            <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: semanticColors.diffRemoved }} />
            <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: semanticColors.skill }} />
          </div>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0 }}>
        <Label color={selected ? c.accentFg : t.text} size={12} weight={selected ? 600 : 500} truncate>
          {def.name}
        </Label>
        {selected && <div style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.accent, flexShrink: 0 }} />}
      </div>
    </div>
  )
}

export function ThemePicker() {
  const t = useTheme()
  const c = useControls()
  const studio = useThemeStudio()
  const [target, setTarget] = useState<ThemeVariant>(t.variant)
  useEffect(() => { setTarget(t.variant) }, [t.variant])
  const [category, setCategory] = useState<'all' | ThemeCategory>('all')

  const allThemes = listThemesForVariant(target, studio.customThemes)
  const activeId = studio.activeThemeIds[target]
  const activeDef = allThemes.find((item) => item.id === activeId) ?? allThemes[0]!
  const filtered = category === 'all' ? allThemes : allThemes.filter((item) => item.category === category)
  const emptyText = 'No custom themes for this mode yet. Create one or import a theme file.'
  const spoken = themePickerSpoken({ category, variant: target, count: filtered.length, emptyText })

  const copyTheme = async (def: KokoThemeDefinition) => {
    try {
      const bg = getResolvedBackground(def.variant)
      await writeClipboardText(exportThemeShareString(def, bg.kind !== 'none' ? bg : undefined))
      toast.success(`${def.name} code copied.`)
    } catch {
      toast.error('Could not copy the theme code.')
    }
  }

  return (
    <>
      <SectionHeading
        id="color-theme"
        title="Color theme"
        accessory={
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Tip label="Import theme" size={24}>
              <IconButton
                size="sm"
                icon={IMPORT_ICON}
                label="Import theme"
                testId="theme-open-import"
                onClick={() => openThemeStudio({ kind: 'import' })}
              />
            </Tip>
            <Tip label="Create theme" size={24}>
              <IconButton
                size="sm"
                secondary
                icon={N.plus}
                label="Create theme"
                testId="theme-open-create"
                onClick={() => openThemeStudio({ kind: 'edit', initial: activeDef, isNew: true })}
              />
            </Tip>
          </div>
        }
      />
      <PageBlock>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingBottom: 30, position: 'relative' }}>
          <div testId="theme-picker-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              {THEME_CATEGORIES.map((item) => {
                const selected = category === item.id
                const count = item.id === 'all' ? allThemes.length : allThemes.filter((th) => th.category === item.id).length
                return (
                  <div
                    key={item.id}
                    testId={`theme-category-${item.id}`}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    onClick={() => setCategory(item.id)}
                    onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setCategory(item.id) }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 4,
                      height: 26,
                      paddingLeft: 10,
                      paddingRight: 10,
                      borderRadius: 999,
                      cursor: 'pointer',
                      backgroundColor: selected ? c.primary.bg : c.ink(0.05),
                      borderWidth: 1,
                      borderColor: selected ? c.acc(0.4) : 'rgba(0, 0, 0, 0)',
                    }}
                  >
                    <Label color={selected ? c.accentFg : t.textSecondary} size={12} weight={selected ? 600 : 500}>
                      {`${item.label} (${count})`}
                    </Label>
                  </div>
                )
              })}
            </div>
            <Segmented
              size="sm"
              testId="theme-picker-variant"
              aria-label="Theme variant to edit"
              options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]}
              value={target}
              onChange={(v) => setTarget(v as ThemeVariant)}
            />
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              paddingLeft: 12,
              paddingRight: 8,
              height: 36,
              borderRadius: 9,
              backgroundColor: c.ink(0.03),
              borderWidth: 1,
              borderColor: t.borderLight,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <div style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: activeDef.seed.surface, borderWidth: 1, borderColor: c.ink(0.24) }} />
                <div style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: activeDef.seed.accent }} />
                <div style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: activeDef.seed.semanticColors.skill }} />
              </div>
              <Label color={t.text} size={12} weight={600} truncate>{activeDef.name}</Label>
              <Label color={t.textSecondary} size={12} truncate>{activeDef.description ?? (activeDef.builtin ? 'Built-in preset' : 'Custom theme')}</Label>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
              <Button
                variant="ghost"
                size="sm"
                testId={`theme-customize-${activeDef.id}`}
                onClick={() => openThemeStudio({ kind: 'edit', initial: activeDef, isNew: !!activeDef.builtin })}
              >
                {activeDef.builtin ? 'Customize' : 'Edit'}
              </Button>
              <Button variant="ghost" size="sm" testId={`theme-copy-${activeDef.id}`} onClick={() => void copyTheme(activeDef)}>
                Copy code
              </Button>
              {!activeDef.builtin && (
                <Button
                  variant="ghost"
                  danger
                  size="sm"
                  testId={`theme-delete-${activeDef.id}`}
                  onClick={() => {
                    deleteCustomTheme(activeDef.id, activeDef.variant)
                    toast.success(`${activeDef.name} deleted.`)
                  }}
                >
                  Delete
                </Button>
              )}
            </div>
          </div>
          {filtered.length === 0 ? (
            <div style={{ paddingTop: 12, paddingBottom: 12 }}>
              <Label color={t.textSecondary} size={13}>
                {emptyText}
              </Label>
            </div>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              {filtered.map((def) => {
                const isActive = def.id === activeDef.id
                return (
                  <div key={`${def.variant}:${def.builtin ? 'b' : 'c'}:${def.id}`} style={{ width: '31.5%', minWidth: 185, flexGrow: 1 }}>
                    <ThemeCard
                      def={def}
                      selected={isActive}
                      onSelect={() => selectTheme(target, def.id)}
                    />
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </PageBlock>
    </>
  )
}

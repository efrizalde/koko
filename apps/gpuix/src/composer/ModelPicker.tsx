// The composer's agent / model / effort panel (`components/koko/ModelPicker.tsx`,
// `ModelPickerTabs.tsx`, `ComposerModelTriggerLabel.tsx`): a panel that opens
// upward from the trigger. A rail on the left lists Favorites and one row per
// agent account (#249); the pane beside it holds a search field, the model list
// (sections, favorites, recents, "Show more"), and the effort card of the
// selected model. The panel keeps one size whichever agent is selected. The pure list logic comes from the shared
// `packages/koko-client/src/models.ts` and the desktop's `lib/accountUi.ts`.
import { useGpuix, useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { followLine, pickerTabs, type PickerTab } from '@/lib/accountUi'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import {
  MODEL_FLAT_LIMIT,
  MODEL_SECTION_PREVIEW,
  backendLabel,
  catalogBackends,
  changeTrait,
  customModelId,
  favoriteEffort,
  favoriteForModel,
  favoriteMatches,
  favoriteSpeedVariant,
  findModel,
  isFastParameter,
  isFavoriteModel,
  modelSections,
  parameterSwitch,
  rememberModel,
  searchModels,
  selectedVariant,
  selectorEffort,
  toggleFavoriteModel,
  traitUnavailableReason,
  traitValues,
  type ModelSection,
} from '../../../../packages/koko-client/src/models.ts'
import type {
  AccountSummary,
  ModelParameter,
  PickerRefusals,
  ProviderInstance,
  ProviderKind,
  ProviderModel,
  ProviderStatus,
} from '../../../../packages/koko-client/src/types.ts'
import { NO_REFUSALS, isRefusedModel, modelOffered, offerableEfforts } from '../../../../packages/koko-client/src/pickerRefusals.ts'
import { Icon } from '../icons.tsx'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { Tip } from '../nav/overlay.tsx'
import { FONT_UI } from '../theme.ts'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Switch } from '../kit/Switch.tsx'
import { useFooterFit } from './footerWidth.tsx'
import { ModelRail, RAIL_WIDTH } from './ModelRail.tsx'
import { observeElementBounds } from '../native/layout.ts'
import { G } from './glyphs.ts'
import { CheckMark, muted, PickerItem, PickerMenu, PopupLayer, popoverStyle } from './Menu.tsx'
import { DURATION, EASE } from '../motion/kit.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { Dim, SwapOnChange } from './motion.tsx'
import { patch, useComposer } from './store.ts'
import { isPrimary } from '../platform/keys.ts'
import { showDialog } from '../dialogs/store.ts'
import {
  burstParticles,
  effortDescription,
  effortTierStyle,
  fastModeStyle,
  isPeakEffort,
  resolveEffortTier,
  tierUpIntensity,
  type EffortTierStyle,
} from './effortVisuals.ts'

const SEARCH_RESULT_LIMIT = 150
const SECTION_STEP = 100
/** The pane right of the rail: search, models, effort. */
const PANE_WIDTH = 328
/** The rail, the pane and the popover's 2 px border. */
const PANEL_WIDTH = RAIL_WIDTH + PANE_WIDTH + 2
/** One fixed height, so switching agent never resizes the popover. */
const PANEL_HEIGHT = 404
/** Effort thumb diameter; the track runs the pane's width less 24 padding. */
const THUMB = 28
const TRACK = PANE_WIDTH - 24
const ROW_RADIUS = 6.4
/** Row heights in the list: a plain row, a row with its description line (4 + 18 + 17 + 4), a section header. */
const ROW_HEIGHT = 28
const DESCRIBED_ROW_HEIGHT = 43
const HEADER_HEIGHT = 35
/** The list's top and bottom padding. */
const LIST_PAD = 4
/** The list's height until its layout is read: the pane less the search field, two dividers and a one-slider footer. */
const LIST_FALLBACK = 250

type Row =
  | { kind: 'default'; key: string }
  | { kind: 'model'; key: string; harness: ProviderKind; model: ProviderModel; showBackend: boolean; disabled?: boolean }
  | { kind: 'more'; key: string; section: string; hidden: number }
  | { kind: 'custom'; key: string; id: string; disabled?: boolean }

type Block = { key: string; label: string | null; icon?: ProviderKind; rows: Row[] }

/** One item of the virtual list (#218): a section header or a row. */
type ListEntry = { kind: 'header'; key: string; block: Block } | { kind: 'row'; key: string; row: Row }

export interface ModelPickerProps {
  /** The thread runs on another machine: its tabs list only the agents installed there and mark the signed-out ones. */
  machineName?: string
  provider: ProviderInstance
  providers: ProviderStatus[]
  instances?: Partial<Record<ProviderKind, string>>
  model?: string | null
  effort?: string | null
  canPickModel: boolean
  canPickProvider: boolean
  canReload: boolean
  loading: boolean
  busy: boolean
  onOpenChange?: (open: boolean) => void
  /** Registers an opener callback while the picker is enabled, so external actions (e.g. "Choose another model") can open it. */
  onRegisterOpen?: (open: () => void) => (() => void) | void
  onModelChange: (model: string, effort: string | undefined) => Promise<boolean>
  onEffortChange: (effort: string) => Promise<boolean>
  onProviderChange: (provider: ProviderInstance, choice?: { model?: string; effort?: string; pinAccount?: boolean }) => Promise<boolean>
  accounts: AccountSummary[]
  accountFollowsDefaults?: boolean
  /** The thread already ran and keeps its account whatever the defaults become (`keepsAccount`). */
  accountKept?: boolean
  accountInstance?: string
  onAccountChange?: (instance: string | null) => Promise<boolean>
  onReload: () => void
  /** The daemon's refusal memory for a configuration (#337), re-read when the panel opens and after a failed pick. */
  loadRefusals?: (provider: ProviderInstance) => Promise<PickerRefusals>
  onBrowseCatalog?: (provider: ProviderInstance, force: boolean) => Promise<ProviderStatus>
  /** The trigger's label (`ComposerModelTriggerLabel`). */
  label: (color: string) => ReactNode
  /** The trigger's lead where the provider mark is not enough (the account dot over the mark); defaults to the mark. */
  lead?: ReactNode
  /** Where the panel opens; the composer's opens upward. */
  side?: 'top' | 'bottom'
  /** The panel's layer; one inside a dialog sits above the dialog's (`nav/overlay.tsx`). */
  priority?: number
}

export function ModelPicker(props: ModelPickerProps) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const [open, setOpen] = useState(false)
  const pressedWhileOpen = useRef(false)
  const dismissedByOutside = useRef(false)
  const triggerRef = useRef<PublicInstance | null>(null)
  const enabled = props.canPickModel || props.canPickProvider || props.canReload
  const fit = useFooterFit()
  const onOpenChangeRef = useRef(props.onOpenChange)
  onOpenChangeRef.current = props.onOpenChange
  useEffect(() => {
    if (!props.onRegisterOpen || !enabled) return
    return props.onRegisterOpen(() => {
      setOpen(true)
      onOpenChangeRef.current?.(true)
    })
  }, [props.onRegisterOpen, enabled])
  const close = () => {
    setOpen(false)
    props.onOpenChange?.(false)
    if (triggerRef.current) renderer?.focusElement?.(triggerRef.current.id)
  }
  return (
    <div style={{ display: 'flex', position: 'relative', minWidth: 0, flexShrink: 1 }}>
      <div
        ref={(el) => {
          triggerRef.current = el
        }}
        testId="model-picker"
        tabIndex={0}
        onMouseDown={() => {
          pressedWhileOpen.current = open
        }}
        onClick={() => {
          if (!enabled) return
          if (dismissedByOutside.current) {
            dismissedByOutside.current = false
            return
          }
          if (pressedWhileOpen.current) {
            pressedWhileOpen.current = false
            close()
            return
          }
          setOpen(true)
          props.onOpenChange?.(true)
        }}
        style={{ display: 'flex', minWidth: 0, flexShrink: 1 }}
      >
        <PickerChip bare truncate open={open} disabled={!enabled} chevron={enabled && fit.model} {...(props.lead ? { lead: props.lead } : { mark: props.provider.kind })}>
          {props.label(t.text)}
        </PickerChip>
      </div>
      {open && (
        // The desktop popover's open (`ModelPicker.tsx:129`): 250 ms smooth-out fade from the trigger.
        <PopupLayer
          side={props.side ?? 'top'}
          align="end"
          sideOffset={6}
          collisionPadding={8}
          testId="model-picker-panel"
          {...(props.priority !== undefined ? { priority: props.priority } : {})}
          onMouseDownOutside={() => {
            dismissedByOutside.current = true
            queueMicrotask(() => {
              dismissedByOutside.current = false
            })
            close()
          }}
          style={{ ...popoverStyle(t), display: 'flex', flexDirection: 'column', width: props.canPickModel ? PANEL_WIDTH : RAIL_WIDTH + 2 }}
        >
          <ModelPickerPanel {...props} close={close} />
        </PopupLayer>
      )}
    </div>
  )
}

function ModelPickerPanel({
  provider,
  providers,
  instances,
  model: committedModel,
  effort: committedEffort,
  canPickModel,
  canPickProvider,
  canReload,
  loading,
  busy,
  onModelChange,
  onEffortChange,
  onProviderChange,
  accounts,
  accountFollowsDefaults,
  accountKept,
  accountInstance,
  onAccountChange,
  onReload,
  loadRefusals,
  onBrowseCatalog,
  machineName,
  priority,
  close,
}: ModelPickerProps & { close: () => void }) {
  const tipPriority = (priority ?? 1) + 1
  const t = useTheme()
  const { renderer } = useGpuix()
  const inputRef = useRef<PublicInstance | null>(null)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Record<string, number>>({})
  const [view, setView] = useState<'all' | 'favorites'>('all')
  const [browse, setBrowse] = useState<(ProviderInstance & { pinAccount?: boolean; status?: ProviderStatus; loading?: boolean }) | null>(null)
  const favorites = useComposer((d) => d.favorites)
  const recents = useComposer((d) => d.recents)
  const showFavorites = view === 'favorites'

  const preview = canPickProvider && browse && browse.kind !== provider.kind ? browse : null
  const viewed = preview ?? provider
  const model = preview ? undefined : committedModel
  const effort = preview ? undefined : committedEffort
  const status = preview?.status ?? providers.find((item) => item.kind === viewed.kind)
  const catalogLoading = preview ? !!preview.loading : loading
  const canReloadCatalog = preview ? !!onBrowseCatalog && status?.supports_model_switch : canReload
  const catalog = useMemo(() => status?.models ?? [], [status?.models])
  const current = model ? findModel(catalog, model) : catalog.find((item) => item.is_default)
  const selectedId = model ? current?.id ?? model : ''
  const multiBackend = useMemo(() => catalogBackends(catalog).length > 1, [catalog])
  const large = catalog.length > MODEL_FLAT_LIMIT
  const agentName = status?.display_name ?? PROVIDER_LABEL[viewed.kind]
  const effortValue = effort ?? selectorEffort(current, model) ?? current?.default_effort ?? null
  const results = useMemo(() => (query.trim() && !showFavorites ? searchModels(catalog, query) : []), [catalog, query, showFavorites])
  const instanceOf = (harness: ProviderKind) => (harness === viewed.kind ? viewed.instance : instances?.[harness] ?? 'default')

  // Refusal memory (#337): re-read when the panel opens, when the viewed
  // agent changes, and after a pick the agent refuses, so a refused value
  // stops being offered without any visible churn when nothing was refused.
  const [refusalsByKey, setRefusalsByKey] = useState<Record<string, PickerRefusals>>({})
  const refusalsSeq = useRef(0)
  const refusalsFor = useCallback(
    (harness: ProviderKind): PickerRefusals => refusalsByKey[`${harness}:${instanceOf(harness)}`] ?? NO_REFUSALS,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [refusalsByKey, viewed.kind, viewed.instance, instances],
  )
  const refreshRefusals = useCallback(
    (targets: ProviderInstance[]) => {
      if (!loadRefusals || !targets.length) return
      const seq = ++refusalsSeq.current
      for (const target of targets) {
        void loadRefusals(target).then((refusals) => {
          if (seq !== refusalsSeq.current) return
          setRefusalsByKey((old) => ({ ...old, [`${target.kind}:${target.instance}`]: refusals }))
        })
      }
    },
    [loadRefusals],
  )
  useEffect(() => {
    refreshRefusals(showFavorites ? providers.map((item) => ({ kind: item.kind, instance: instanceOf(item.kind) })) : [viewed])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshRefusals, viewed.kind, viewed.instance, showFavorites])
  /** The selected model id for a harness's rows: only the committed agent has one. */
  const currentIdFor = (harness: ProviderKind) => (harness === provider.kind && !preview ? selectedId : null)
  const offeredModels = (harness: ProviderKind, items: ProviderModel[]) =>
    items.filter((item) => modelOffered(refusalsFor(harness), item.id, currentIdFor(harness)))

  const blocks = useMemo<Block[]>(() => {
    const modelRow = (section: string, item: ProviderModel, showBackend = false, harness: ProviderKind = viewed.kind): Row => ({
      kind: 'model',
      key: `${section}:${harness}:${item.id}`,
      harness,
      model: item,
      showBackend,
      // The current model stays visible when refused, shown disabled.
      disabled: isRefusedModel(refusalsFor(harness), item.id) && item.id === currentIdFor(harness),
    })
    const search = query.trim()
    if (showFavorites) {
      const out: Block[] = []
      for (const item of providers) {
        if (!item.available || (item.kind !== provider.kind && !canPickProvider)) continue
        const starred = favorites
          .filter((f) => f.kind === item.kind && (f.instance ?? 'default') === instanceOf(item.kind))
          .map((f) => item.models?.find((entry) => favoriteMatches(f, entry)) ?? { id: f.id, display_name: f.id })
          .filter((entry, index, list) => list.findIndex((other) => other.id === entry.id) === index)
        const shown = offeredModels(item.kind, search ? searchModels(starred, search) : starred)
        if (!shown.length) continue
        const backends = catalogBackends(item.models ?? []).length > 1
        out.push({ key: `favorites:${item.kind}`, label: item.display_name, icon: item.kind, rows: shown.map((entry) => modelRow('favorites', entry, backends, item.kind)) })
      }
      return out
    }
    if (search) {
      const shown = offeredModels(viewed.kind, results).slice(0, SEARCH_RESULT_LIMIT)
      const out: Block[] = []
      if ('agent default'.includes(search.toLowerCase())) out.push({ key: 'default', label: null, rows: [{ kind: 'default', key: 'default' }] })
      const sections: ModelSection<ProviderModel>[] = multiBackend ? modelSections(shown) : [{ key: 'results', label: null, models: shown }]
      for (const section of sections) out.push({ key: section.key, label: section.label, rows: section.models.map((item) => modelRow(section.key, item)) })
      const custom = customModelId(search)
      if (custom && !catalog.some((item) => item.id === custom) && (!results.length || /[/:.@-]/.test(custom)) && modelOffered(refusalsFor(viewed.kind), custom, currentIdFor(viewed.kind)))
        out.push({ key: 'custom', label: null, rows: [{ kind: 'custom', key: 'custom', id: custom, disabled: isRefusedModel(refusalsFor(viewed.kind), custom) }] })
      return out
    }
    const out: Block[] = [{ key: 'default', label: null, rows: [{ kind: 'default', key: 'default' }] }]
    if (model && !current) out[0]!.rows.push({ kind: 'custom', key: 'current-custom', id: model, disabled: isRefusedModel(refusalsFor(viewed.kind), model) })
    const sections = modelSections(catalog)
    const grouped = sections.length > 1
    if (grouped) {
      const starred = offeredModels(viewed.kind, catalog.filter((item) => isFavoriteModel(favorites, viewed.kind, item, viewed.instance)))
      if (starred.length) out.push({ key: 'starred', label: 'Favorites', rows: starred.map((item) => modelRow('starred', item, multiBackend)) })
      const recent = offeredModels(
        viewed.kind,
        (recents[`${viewed.kind}:${viewed.instance}`] ?? [])
          .map((id) => findModel(catalog, id))
          .filter((item): item is ProviderModel => !!item && !isFavoriteModel(favorites, viewed.kind, item, viewed.instance))
          .filter((item, index, list) => list.indexOf(item) === index),
      )
      if (recent.length) out.push({ key: 'recent', label: 'Recent', rows: recent.map((item) => modelRow('recent', item, multiBackend)) })
    }
    for (const section of sections) {
      const offered = offeredModels(viewed.kind, section.models)
      const limit = grouped && large ? expanded[section.key] ?? MODEL_SECTION_PREVIEW : offered.length
      const rows: Row[] = offered.slice(0, limit).map((item) => modelRow(section.key, item))
      const hidden = offered.length - limit
      if (hidden > 0) rows.push({ kind: 'more', key: `${section.key}:more`, section: section.key, hidden })
      out.push({ key: section.key, label: section.label, rows })
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canPickProvider, catalog, current, expanded, favorites, large, model, multiBackend, provider.kind, viewed.kind, viewed.instance, providers, instances, query, recents, results, showFavorites, refusalsByKey])

  // The list fills what the pane leaves it (the footer varies with the model), so it is read back from the layout.
  const [measured, setMeasured] = useState<number | null>(null)
  const listHeight = measured ?? LIST_FALLBACK
  const isSelected = (row: Row) =>
    !preview && (row.kind === 'default' ? !selectedId : row.kind === 'model' ? row.harness === provider.kind && row.model.id === selectedId : row.kind === 'custom' && row.id === selectedId)
  const rows = useMemo(() => blocks.flatMap((block) => block.rows), [blocks])
  // A refused current value stays visible but cannot be navigated to or picked.
  const navigableRows = useMemo(() => rows.filter((row) => !(row.kind !== 'default' && row.kind !== 'more' && row.disabled)), [rows])
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const activeRow = navigableRows.find((row) => row.key === activeKey) ?? (query.trim() ? navigableRows[0] : navigableRows.find(isSelected) ?? navigableRows[0])
  const shortcutRows = useMemo(() => rows.filter((row): row is Extract<Row, { kind: 'model' }> => row.kind === 'model' && !row.disabled).slice(0, 9), [rows])
  const shortcutOf = useMemo(() => new Map(shortcutRows.map((row, index) => [row.key, index + 1])), [shortcutRows])

  // A large catalog's list already has a fixed height: it is a native virtual list, which lays out and paints only the
  // rows near its viewport (#218). Small catalogs and Favorites keep the plain scroll box, which sizes to its content.
  const virtual = large && !showFavorites
  const entries = useMemo<ListEntry[]>(
    () =>
      virtual
        ? blocks.flatMap((block): ListEntry[] => [
            ...(block.label ? [{ kind: 'header' as const, key: `header:${block.key}`, block }] : []),
            ...block.rows.map((row) => ({ kind: 'row' as const, key: row.key, row })),
          ])
        : [],
    [virtual, blocks],
  )
  const listRef = useRef<PublicInstance | null>(null)
  useEffect(() => {
    const id = listRef.current?.id
    if (id == null || !renderer) return
    return observeElementBounds(renderer, { id }, (event) => { if (event.rect) setMeasured((old) => (old !== null && Math.abs(old - event.rect!.height) < 0.5 ? old : event.rect!.height)) })
  }, [renderer, virtual, canPickModel])
  /** The list items in view, as the native list last reported them (its first item is the top padding). */
  const visibleRange = useRef({ first: 0, last: 0 })
  /** Keep the row the arrow keys moved to in view: the virtual list lays out only what is near its viewport. */
  const reveal = (key: string) => {
    const list = listRef.current
    if (!virtual || !list) return
    const at = entries.findIndex((entry) => entry.key === key)
    if (at < 0) return
    const item = at + 1
    const { first, last } = visibleRange.current
    if (item > first && item < last - 1) return
    const height = (index: number) => {
      if (index === 0) return LIST_PAD
      const entry = entries[index - 1]
      if (!entry) return 0
      if (entry.kind === 'header') return HEADER_HEIGHT
      return entry.row.kind === 'model' && entry.row.model.description ? DESCRIBED_ROW_HEIGHT : ROW_HEIGHT
    }
    if (item <= first) {
      // Upward: the row at the top, with its section header when it is the section's first row.
      const above = item - 1
      renderer?.scrollToItem?.(list.id, above === 0 || entries[above - 1]?.kind === 'header' ? above : item)
      return
    }
    // Downward: the row's bottom edge on the list's bottom edge.
    let top = 0
    for (let index = 0; index < item; index++) top += height(index)
    let target = top + height(item) - listHeight
    let index = 0
    while (index < item && target >= height(index)) target -= height(index++)
    renderer?.scrollToItem?.(list.id, index, Math.max(0, target))
  }

  // The speed tier of the selected model, for a star to capture beside the effort.
  const fastParameter = current?.parameters?.find(isFastParameter)
  const speedValue = fastParameter ? traitValues(current, model)[fastParameter.id] : undefined
  const star = (row: Row) => {
    if (row.kind !== 'model') return
    const instance = instanceOf(row.harness)
    const existing = favoriteForModel(favorites, row.harness, row.model, instance)
    // Starring the selected model captures its effort and speed; starring
    // another captures the current effort when that model offers it.
    // Re-starring the selected favorite with a changed combination updates
    // it; any other star on a favorite removes it.
    const offered = [...(row.model.efforts ?? []), ...(row.model.variants ?? []).flatMap((variant) => variant.efforts ?? [])]
    const config = preview
      ? undefined
      : isSelected(row)
        ? { effort: effortValue, speed: speedValue }
        : !existing && effortValue && offered.includes(effortValue)
          ? { effort: effortValue }
          : undefined
    patch((d) => ({ favorites: toggleFavoriteModel(d.favorites, row.harness, row.model, instance, config) }))
  }

  const pick = async (row: Row) => {
    if (busy) return
    if (row.kind !== 'default' && row.kind !== 'more' && row.disabled) return
    if (row.kind === 'more') {
      setExpanded((value) => ({ ...value, [row.section]: (value[row.section] ?? MODEL_SECTION_PREVIEW) + SECTION_STEP }))
      return
    }
    const held = row.kind === 'model' && row.harness === provider.kind && row.model.id === selectedId && model ? selectedVariant(row.model, model) : undefined
    // A favorite restores its stored combination: speed picks the variant,
    // effort wins over carrying the current one. A stored value the model
    // no longer offers, or the agent refused, falls through to the
    // ordinary choice below instead of being sent.
    const favorite = row.kind === 'model' ? favoriteForModel(favorites, row.harness, row.model, instanceOf(row.harness)) : undefined
    const speedVariant = row.kind === 'model' ? favoriteSpeedVariant(row.model, held?.id ?? row.model.id, favorite) : undefined
    const id = row.kind === 'model' ? speedVariant?.id ?? held?.id ?? row.model.id : row.kind === 'custom' ? row.id : undefined
    const variantEfforts = speedVariant?.efforts?.length ? speedVariant.efforts : held?.efforts
    const nextEfforts = variantEfforts?.length ? variantEfforts : row.kind === 'model' ? row.model.efforts ?? [] : []
    const harness = row.kind === 'model' ? row.harness : viewed.kind
    // Never carry a refused effort into the next model: fall to its
    // default, then to the first step still offered, else none.
    const offeredSteps = offerableEfforts(nextEfforts, refusalsFor(harness), [speedVariant?.id, held?.id, row.kind === 'model' ? row.model.id : undefined, id], null).steps
    const wantedDefault = speedVariant?.default_effort ?? held?.default_effort ?? (row.kind === 'model' ? row.model.default_effort ?? undefined : undefined)
    const nextEffort =
      favoriteEffort(favorite, offeredSteps) ??
      (harness === provider.kind && effortValue && offeredSteps.includes(effortValue)
        ? effortValue
        : wantedDefault && offeredSteps.includes(wantedDefault)
          ? wantedDefault
          : nextEfforts.length
            ? offeredSteps[0]
            : wantedDefault)
    const saved =
      harness === provider.kind
        ? await onModelChange(id ?? '', nextEffort)
        : await onProviderChange({ kind: harness, instance: instanceOf(harness) }, { model: id, effort: nextEffort, pinAccount: preview?.pinAccount })
    if (saved) {
      if (id) {
        const key = `${harness}:${instanceOf(harness)}`
        patch((d) => ({ recents: { ...d.recents, [key]: rememberModel(d.recents[key] ?? [], row.kind === 'model' ? row.model.id : id) } }))
      }
      close()
    } else {
      // The agent may just have refused this value; re-read its memory so
      // the still-open panel stops offering it.
      refreshRefusals([{ kind: harness, instance: instanceOf(harness) }])
    }
  }

  const onKeyDown = (key: string, cmd: boolean) => {
    if (key === 'escape') {
      close()
      return
    }
    if (cmd && /^[1-9]$/.test(key)) {
      const row = shortcutRows[Number(key) - 1]
      if (row) void pick(row)
      return
    }
    if (!navigableRows.length) return
    if (key === 'down' || key === 'up') {
      const step = key === 'down' ? 1 : -1
      const index = activeRow ? navigableRows.indexOf(activeRow) : -1
      const next = navigableRows[(index + step + navigableRows.length) % navigableRows.length]!.key
      setActiveKey(next)
      reveal(next)
    } else if (key === 'enter' && activeRow) {
      void pick(activeRow)
    } else if (key === 'd' && cmd && activeRow?.kind === 'model') {
      star(activeRow)
    }
  }

  const tabs = useMemo(
    () =>
      pickerTabs({
        agents: providers.map((item) => ({ kind: item.kind, display_name: item.display_name, available: item.available })),
        accounts,
        current: { kind: viewed.kind, instance: preview?.instance ?? accountInstance ?? provider.instance },
        canPickProvider,
        starredView: showFavorites,
        ...(machineName ? { machineName } : {}),
      }),
    [accountInstance, accounts, canPickProvider, machineName, viewed.kind, preview?.instance, provider.instance, providers, showFavorites],
  )
  const follow = preview ? null : followLine({ accounts, current: { kind: provider.kind, instance: accountInstance ?? provider.instance }, followsDefaults: accountFollowsDefaults, kept: accountKept })

  const focusInput = () => {
    if (inputRef.current) renderer?.focusElement?.(inputRef.current.id)
  }
  const resetList = () => {
    setQuery('')
    setExpanded({})
    setActiveKey(null)
  }
  const browseCatalog = (next: NonNullable<typeof browse>, force = false) => {
    const request = { ...next, loading: !!onBrowseCatalog }
    setBrowse(request)
    if (!onBrowseCatalog) return
    void onBrowseCatalog({ kind: next.kind, instance: next.instance }, force).catch(() => undefined).then((status) => {
      setBrowse((active) => active === request ? { ...request, status: status ?? request.status, loading: false } : active)
    })
  }
  const selectAccountTab = async (tab: Extract<PickerTab, { type: 'account' }>) => {
    if (busy || tab.disabled) return
    // An agent that isn't set up opens its setup, and an account that needs sign-in its sign-in sheet.
    // A login on another machine can't be fixed from here; its tooltip says where.
    if (tab.notSetUp) {
      close()
      void import('../settings/SettingsScreen.tsx').then((m) => m.openSettingsTab('agents'))
      return
    }
    if (tab.needsSignIn) {
      if (tab.signedOutOn) return
      close()
      // Antigravity's own login is the machine's terminal login: signed in from Accounts, where it is asked for as that.
      if (tab.kind === 'antigravity' && tab.instance === 'default') void import('../settings/SettingsScreen.tsx').then((m) => m.openSettingsTab('accounts'))
      else showDialog({ kind: 'account', provider: tab.kind, instance: tab.instance })
      return
    }
    if (tab.kind === provider.kind) {
      setView('all')
      setBrowse(null)
      const changeAccount = tab.instance !== (accountInstance ?? provider.instance) || (accountFollowsDefaults && tab.multi)
      if (preview || changeAccount) resetList()
      if (changeAccount) {
        if (onAccountChange) await onAccountChange(tab.instance)
        else await onProviderChange({ kind: tab.kind, instance: tab.instance }, { pinAccount: true })
      }
      focusInput()
      return
    }
    setView('all')
    resetList()
    const next = { kind: tab.kind, instance: tab.instance }
    if (canPickModel) browseCatalog({ ...next, pinAccount: tab.multi || undefined })
    else await onProviderChange(next, tab.multi ? { pinAccount: true } : undefined)
    focusInput()
  }

  const divider = <div style={{ height: 1, marginLeft: 12, marginRight: 12, flexShrink: 0, backgroundColor: ink(t, 0.07) }} />

  // Rows keep their React output while their inputs hold (#218): the handlers are stable and call the latest closures.
  const latest = useRef({ pick, star })
  latest.current = { pick, star }
  const onRowHover = useCallback((key: string) => setActiveKey(key), [])
  const onRowPick = useCallback((row: Row) => void latest.current.pick(row), [])
  const onRowStar = useCallback((row: Row) => latest.current.star(row), [])
  const renderRow = (row: Row) => {
    const favorite = row.kind === 'model' ? favoriteForModel(favorites, row.harness, row.model, instanceOf(row.harness)) : undefined
    const rowFast = row.kind === 'model' ? row.model.parameters?.find(isFastParameter) : undefined
    const fastOn = !!favorite?.speed && !!rowFast && parameterSwitch(rowFast)?.on === favorite.speed
    const favoriteDetail = favorite
      ? [favorite.effort ? formatEffort(favorite.effort) : null, fastOn ? 'Fast' : null].filter(Boolean).join(' · ') || undefined
      : undefined
    // The selected favorite whose combination changed: its star updates
    // the stored effort instead of removing it.
    const starUpdates =
      !!favorite && !preview && isSelected(row) &&
      ((favorite.effort ?? null) !== (effortValue ?? null) || (favorite.speed ?? null) !== (speedValue ?? null))
    return (
      <ModelRow
        key={row.key}
        row={row}
        agentName={agentName}
        active={row.key === activeRow?.key}
        shortcut={shortcutOf.get(row.key)}
        selected={isSelected(row)}
        favorite={!!favorite}
        favoriteDetail={favoriteDetail}
        starUpdates={starUpdates}
        starOnHover={showFavorites}
        onHover={onRowHover}
        onPick={onRowPick}
        onStar={onRowStar}
        tipPriority={tipPriority}
      />
    )
  }
  // The empty states and the result cap, after the rows in either list.
  const notes: [string, ReactNode][] = []
  if (showFavorites && !rows.length)
    notes.push(['note:favorites', (
      <div style={{ display: 'flex', justifyContent: 'center', paddingLeft: 24, paddingRight: 24, paddingTop: 28, paddingBottom: 28 }}>
        <Label color={muted(t, 0.7)} style={{ textAlign: 'center' }}>
          {query.trim() ? `No favorites match “${query.trim()}”` : 'Star a model to keep it here, whichever agent it belongs to.'}
        </Label>
      </div>
    )])
  if (!showFavorites && query.trim() && results.length === 0 && !blocks.some((b) => b.key === 'custom'))
    notes.push(['note:none', (
      <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 24, paddingBottom: 24 }}>
        <Label color={muted(t, 0.7)}>{`No models match “${query.trim()}”`}</Label>
      </div>
    )])
  if (!showFavorites && results.length > SEARCH_RESULT_LIMIT)
    notes.push(['note:limit', (
      <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 8, paddingBottom: 6 }}>
        <Label color={muted(t, 0.5)} size={13}>{`Showing ${SEARCH_RESULT_LIMIT} of ${results.length}. Add a word to narrow the list.`}</Label>
      </div>
    )])
  if (!showFavorites && catalog.length === 0 && !query.trim())
    notes.push(['note:empty', (
      <div style={{ display: 'flex', paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 8 }}>
        <Label color={muted(t, 0.6)} size={13} lineHeight={17.875} style={{ flexShrink: 1, minWidth: 0 }}>
          {catalogLoading ? 'Loading models…' : `${agentName} didn’t list any models. It uses its own setting until you reload or enter an ID.`}
        </Label>
      </div>
    )])

  const rail = (
    <ModelRail
      tabs={tabs}
      busy={busy}
      bordered={canPickModel}
      tipPriority={tipPriority}
      onStarred={() => {
        setView('favorites')
        setBrowse(null)
        setActiveKey(null)
        focusInput()
      }}
      onAccount={(tab) => void selectAccountTab(tab)}
    />
  )
  if (!canPickModel) return <div style={{ display: 'flex', flexDirection: 'column', maxHeight: PANEL_HEIGHT }}>{rail}</div>
  return (
    <div style={{ display: 'flex', flexDirection: 'row', height: PANEL_HEIGHT }}>
      {rail}
      <div style={{ display: 'flex', flexDirection: 'column', width: PANE_WIDTH, minWidth: 0, height: '100%' }}>
        {follow && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 28, paddingLeft: 12, paddingRight: 12, flexShrink: 0 }}>
            <Label color={t.textSecondary} size={13} truncate>
              {follow.text}
            </Label>
            {follow.state === 'pinned' && (
              <>
                <div style={{ flexGrow: 1 }} />
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => void onAccountChange?.(null)}>{follow.action}</Button>
              </>
            )}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, flexShrink: 0 }}>
          <SearchField
            ref={(el: PublicInstance | null) => {
              inputRef.current = el
            }}
            testId="model-search"
            label={showFavorites ? 'Search favorites' : `Search ${agentName} models`}
            placeholder={showFavorites ? 'Search favorites' : `Search ${agentName} models`}
            autoFocus
            width="100%"
            value={query}
            onChange={(value) => {
              setQuery(value)
              setActiveKey(null)
            }}
            onKeyDown={(e) => onKeyDown(e.key ?? '', isPrimary(e.modifiers))}
            // The input consumes Enter as its own submit action; it never reaches onKeyDown.
            onSubmit={() => onKeyDown('enter', false)}
          />
          {canReloadCatalog && <ReloadButton loading={catalogLoading} tipPriority={tipPriority} onReload={preview ? () => browseCatalog(preview, true) : onReload} />}
        </div>
        {divider}
        {virtual ? (
          <virtual-list
            ref={(el: PublicInstance | null) => {
              listRef.current = el
            }}
            testId="model-list"
            estimatedItemHeight={ROW_HEIGHT}
            onVisibleRange={(event: { startIndex?: number; endIndex?: number }) => {
              visibleRange.current = { first: event.startIndex ?? 0, last: event.endIndex ?? 0 }
            }}
            style={{ width: '100%', flexGrow: 1, flexShrink: 1, minHeight: 0 }}
          >
            <div key="pad:top" style={{ height: LIST_PAD, flexShrink: 0 }} />
            {entries.map((entry) => (
              <div key={entry.key} style={{ display: 'flex', flexDirection: 'column', width: '100%', paddingLeft: LIST_PAD, paddingRight: LIST_PAD }}>
                {entry.kind === 'header' ? <SectionHeader label={entry.block.label!} icon={entry.block.icon} /> : renderRow(entry.row)}
              </div>
            ))}
            {notes.map(([key, note]) => (
              <div key={key} style={{ display: 'flex', flexDirection: 'column', width: '100%', paddingLeft: LIST_PAD, paddingRight: LIST_PAD }}>
                {note}
              </div>
            ))}
            <div key="pad:bottom" style={{ height: LIST_PAD, flexShrink: 0 }} />
          </virtual-list>
        ) : (
          <div
            testId="model-list"
            style={{ display: 'flex', flexDirection: 'column', padding: LIST_PAD, overflowY: 'scroll', flexGrow: 1, flexShrink: 1, minHeight: 0 }}
          >
            {blocks.map((block) => (
              <div key={block.key} style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, width: '100%', minWidth: 0 }}>
                {block.label && <SectionHeader label={block.label} icon={block.icon} />}
                {block.rows.map(renderRow)}
              </div>
            ))}
            {notes.map(([key, note]) => (
              <div key={key} style={{ display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
                {note}
              </div>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          {!preview && <ModelFooter
            current={current}
            model={model}
            effort={effort}
            onClose={close}
            fallbackEfforts={status?.supported_efforts}
            busy={busy}
            divider={divider}
            tipPriority={tipPriority}
            refusals={refusalsFor(provider.kind)}
            onPickFailed={() => refreshRefusals([provider])}
            onModelChange={onModelChange}
            onEffortChange={onEffortChange}
          />}
        </div>
      </div>
    </div>
  )
}

/** Reload the agent's model list; next to the search field. */
function ReloadButton({ loading, tipPriority, onReload }: { loading: boolean; tipPriority?: number; onReload: () => void }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  return (
    <Tip label={loading ? 'Refreshing models…' : 'Refresh model catalog'} side="bottom" size={28} priority={tipPriority}>
      <div
        testId="model-reload"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={() => !loading && onReload()}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 28,
          height: 28,
          borderRadius: ROW_RADIUS,
          flexShrink: 0,
          cursor: 'pointer',
          ...(hover && !loading ? { backgroundColor: t.buttonSecondaryHover } : {}),
        }}
      >
        {loading ? <MatrixLoader /> : <Icon source={G.refresh} size={14} color={hover ? t.text : muted(t, 0.6)} />}
      </div>
    </Tip>
  )
}

/** A section's label over its rows ("Favorites", "Recent", a backend). */
const SectionHeader = memo(function SectionHeader({ label, icon }: { label: string; icon?: ProviderKind }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 10, paddingBottom: 4 }}>
      {icon && <ProviderMark kind={icon} size={11} />}
      <Label color={muted(t, 0.5)} size={13} truncate>
        {label}
      </Label>
    </div>
  )
})

/** Same row content: a rebuilt `Row` for the same model (every keystroke rebuilds the list) keeps the rendered row. */
function sameRowData(a: Row, b: Row): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || a.key !== b.key) return false
  switch (a.kind) {
    case 'model': {
      const other = b as typeof a
      return a.model === other.model && a.harness === other.harness && a.showBackend === other.showBackend && !!a.disabled === !!other.disabled
    }
    case 'more': return a.hidden === (b as typeof a).hidden && a.section === (b as typeof a).section
    case 'custom': return a.id === (b as typeof a).id && !!a.disabled === !!(b as typeof a).disabled
    case 'default': return true
  }
}

interface ModelRowProps {
  row: Row
  agentName: string
  active: boolean
  shortcut?: number
  selected: boolean
  favorite: boolean
  /** The favorite's stored combination (`High · Fast`), shown quietly beside the name. */
  favoriteDetail?: string
  /** The star updates the favorite's stored effort rather than removing it. */
  starUpdates?: boolean
  starOnHover: boolean
  tipPriority?: number
  onHover: (key: string) => void
  onPick: (row: Row) => void
  onStar: (row: Row) => void
}

const sameModelRow = (a: ModelRowProps, b: ModelRowProps) =>
  a.active === b.active && a.shortcut === b.shortcut && a.selected === b.selected && a.favorite === b.favorite &&
  a.favoriteDetail === b.favoriteDetail && a.starUpdates === b.starUpdates &&
  a.starOnHover === b.starOnHover && a.agentName === b.agentName && a.tipPriority === b.tipPriority &&
  a.onHover === b.onHover && a.onPick === b.onPick && a.onStar === b.onStar && sameRowData(a.row, b.row)

/** `PickerRow`: the selected model keeps a soft fill; the trailing edge holds ⌘N and the star. */
const ModelRow = memo(function ModelRow({
  row,
  agentName,
  active,
  shortcut,
  selected,
  favorite,
  favoriteDetail,
  starUpdates,
  starOnHover,
  tipPriority,
  onHover,
  onPick,
  onStar,
}: ModelRowProps) {
  const t = useTheme()
  const starClicked = useRef(false)
  const disabled = (row.kind === 'model' || row.kind === 'custom') && !!row.disabled
  const base = {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    minWidth: 0,
    paddingLeft: 8,
    paddingRight: 6,
    borderRadius: ROW_RADIUS,
    cursor: 'default' as const,
    ...(disabled ? { opacity: 0.55 } : {}),
    ...(selected ? { backgroundColor: t.buttonSecondary } : active && !disabled ? { backgroundColor: t.buttonSecondaryHover } : {}),
  }
  if (row.kind === 'more') {
    return (
      <div onMouseMove={() => onHover(row.key)} onClick={() => onPick(row)} style={{ ...base, height: ROW_HEIGHT }}>
        <Label color={muted(t, 0.6)} truncate>{`Show ${Math.min(row.hidden, SECTION_STEP)} more`}</Label>
      </div>
    )
  }
  let title: string
  let detail: string | null = null
  let description: string | null = null
  if (row.kind === 'default') {
    title = 'Agent default'
    description = null
    void agentName
  } else if (row.kind === 'custom') {
    title = row.id
    detail = disabled ? 'Not available for this agent' : selected ? 'Custom ID' : 'Use as model ID'
  } else {
    title = row.model.display_name
    description = disabled ? 'Not available for this agent' : row.model.description ?? null
    detail = disabled ? null : [favoriteDetail, row.showBackend && row.model.provider ? backendLabel(row.model.provider) : null].filter(Boolean).join(' · ') || null
  }
  return (
    <div
      testId={row.kind === 'model' ? `model-row-${row.model.id}` : `model-row-${row.kind}`}
      onMouseMove={() => !active && onHover(row.key)}
      onClick={() => {
        if (starClicked.current) {
          starClicked.current = false
          return
        }
        onPick(row)
      }}
      style={{ ...base, ...(description ? { minHeight: 38, paddingTop: 4, paddingBottom: 4 } : { height: ROW_HEIGHT }) }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          <Label color={t.text} lineHeight={18} truncate>
            {title}
          </Label>
          {detail && (
            <Label color={muted(t, 0.5)} size={13} style={{ flexShrink: 0 }}>
              {detail}
            </Label>
          )}
        </div>
        {description && (
          <Label color={muted(t, 0.5)} size={13} lineHeight={17} truncate>
            {description}
          </Label>
        )}
      </div>
      {shortcut && <Kbd keys={['⌘', String(shortcut)]} testId={`model-shortcut-${shortcut}`} />}
      {row.kind === 'model' && (
        <Tip label={starUpdates ? 'Update favorite effort' : favorite ? 'Remove from favorites' : 'Pin to favorites'} side="left" size={22} priority={tipPriority}>
          <div
            onMouseDown={() => {
              starClicked.current = true
            }}
            onClick={() => onStar(row)}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 22,
              height: 22,
              borderRadius: 4.8,
              flexShrink: 0,
              opacity: (favorite && !starOnHover) || active ? 1 : 0,
            }}
          >
            <Icon source={favorite ? G.starFilled : G.star} size={12} color={favorite ? t.v('--color-accent-yellow') : muted(t, 0.5)} />
          </div>
        </Tip>
      )}
    </div>
  )
}, sameModelRow)

/** `ModelFooter`: the effort + fast/UltraCode/Reset controls and one row per other trait. */
function ModelFooter({
  current,
  model,
  effort,
  fallbackEfforts,
  busy,
  divider,
  tipPriority,
  refusals,
  onPickFailed,
  onModelChange,
  onEffortChange,
  onClose,
}: {
  onClose: () => void
  current: ProviderModel | undefined
  model?: string | null
  effort?: string | null
  fallbackEfforts?: string[]
  busy: boolean
  divider: ReactNode
  tipPriority?: number
  refusals: PickerRefusals
  onPickFailed: () => void
  onModelChange: (model: string, effort: string | undefined) => Promise<boolean>
  onEffortChange: (effort: string) => Promise<boolean>
}) {
  const t = useTheme()
  const variant = selectedVariant(current, model)
  const catalogEfforts = useMemo(() => (current ? (variant?.efforts?.length ? variant.efforts : current.efforts ?? []) : fallbackEfforts ?? []), [current, variant?.efforts, fallbackEfforts])
  const defaultEffort = variant?.default_effort ?? current?.default_effort ?? null
  const effortValue = effort ?? selectorEffort(current, model) ?? defaultEffort
  // Refused steps leave the slider; a refused current effort stays as a
  // dimmed step that cannot be committed again (#337).
  const { steps: efforts, refused: refusedSteps } = offerableEfforts(catalogEfforts, refusals, [variant?.id, current?.id, model], effortValue)
  const parameters = current?.parameters ?? []
  const traits = traitValues(current, model)
  const [pending, setPending] = useState<{ id: string; value: string; from: string | undefined } | null>(null)
  const shown = pending && pending.from === variant?.id ? { ...traits, [pending.id]: pending.value } : traits

  const change = async (parameter: string, value: string) => {
    if (!current || busy || traits[parameter] === value) return
    const next = changeTrait(current, model, parameter, value)
    if (!next) return
    const nextEfforts = next.efforts?.length ? next.efforts : current.efforts ?? []
    const offeredSteps = offerableEfforts(nextEfforts, refusals, [next.id, current.id, model], null).steps
    const wantedDefault = next.default_effort ?? current.default_effort ?? undefined
    const nextEffort =
      effortValue && offeredSteps.includes(effortValue) ? effortValue : wantedDefault && offeredSteps.includes(wantedDefault) ? wantedDefault : nextEfforts.length ? offeredSteps[0] : wantedDefault
    setPending({ id: parameter, value, from: variant?.id })
    if (!(await onModelChange(next.id, nextEffort))) {
      setPending(null)
      onPickFailed()
    }
  }

  const fast = parameters.find(isFastParameter)
  const fastToggle = fast ? parameterSwitch(fast)! : null
  const fastOn = !!fast && !!fastToggle && (shown[fast.id] ?? fast.default) === fastToggle.on
  const fastReason = fast && fastToggle && current ? traitUnavailableReason(current, model, fast.id, fastOn ? fastToggle.off : fastToggle.on) : null
  const rows = parameters.filter((parameter) => parameter !== fast)
  const hasEffort = efforts.length > 1
  const traitsChanged = parameters.some((parameter) => (shown[parameter.id] ?? parameter.default) !== parameter.default)
  const effortChanged = hasEffort && !!defaultEffort && effortValue !== defaultEffort
  const reset = async () => {
    if (!current || busy) return
    let selector: string | null | undefined = model
    let target = variant
    for (const parameter of parameters) {
      if (traitValues(current, selector)[parameter.id] === parameter.default) continue
      const next = changeTrait(current, selector, parameter.id, parameter.default)
      if (next) {
        selector = next.id
        target = next
      }
    }
    const wantedDefault = (hasEffort ? target?.default_effort ?? current.default_effort : undefined) ?? undefined
    const nextDefault = wantedDefault && efforts.includes(wantedDefault) && !refusedSteps.has(wantedDefault) ? wantedDefault : efforts.find((step) => !refusedSteps.has(step))
    if (selector !== model) {
      setPending(null)
      if (!(await onModelChange(selector!, nextDefault))) onPickFailed()
    } else if (effortChanged && nextDefault) {
      if (!(await onEffortChange(nextDefault))) onPickFailed()
    }
  }
  const commitEffort = async (next: string) => {
    const saved = await onEffortChange(next)
    if (!saved) onPickFailed()
    return saved
  }
  const dark = t.variant === 'dark'
  const fastColors = fastModeStyle(dark)
  const changed = traitsChanged || effortChanged
  const fastControl = fast && fastToggle
    ? {
        active: fastOn,
        disabled: busy || !!fastReason,
        reason: fastReason,
        onToggle: () => void change(fast.id, fastOn ? fastToggle.off : fastToggle.on),
      }
    : undefined

  // For models without an effort slider that still offer Fast mode, keep a compact switch row.
  const fastRow =
    !hasEffort && fast && fastToggle ? (
      <Dim dimmed={busy} style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 8 }}>
        <div testId="fast-row" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
          <Icon source={fastOn ? G.bolt : G.boltOutline} size={16} color={fastOn ? fastColors.accent : t.textSecondary} />
          <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
            <Label color={t.text} weight={500}>Fast mode</Label>
            {fastReason && <Label color={t.textTertiary} size={11} lineHeight={14} truncate>{fastReason}</Label>}
          </div>
          {changed && <CompactResetButton disabled={busy} tipPriority={tipPriority} onReset={() => void reset()} />}
          <Tip label={fastReason ?? (fastOn ? 'Fast mode on — click to switch back to standard speed' : 'Fast mode — prioritize response speed')} side="top" size={24} priority={tipPriority}>
            <Switch testId="fast-toggle" aria-label={fastOn ? 'Turn off fast mode' : 'Turn on fast mode'} checked={fastOn} disabled={busy || !!fastReason} onCheckedChange={(next) => void change(fast.id, next ? fastToggle.on : fastToggle.off)} />
          </Tip>
        </div>
      </Dim>
    ) : null

  if (!rows.length && !hasEffort && !fast) return null
  return (
    <>
      {divider}
      {fastRow}
      {hasEffort ? (
        <EffortSlider
          onEscape={onClose}
          efforts={efforts}
          refused={refusedSteps}
          value={effortValue}
          defaultEffort={defaultEffort}
          disabled={busy}
          tipPriority={tipPriority}
          fast={fastControl}
          onReset={changed ? () => void reset() : undefined}
          onChange={commitEffort}
        />
      ) : null}
      {rows.length > 0 && (
        <Dim dimmed={busy} style={{ paddingLeft: 4, paddingRight: 4, paddingBottom: 4, paddingTop: hasEffort || fast ? 2 : 4 }}>
          {rows.map((parameter) => (
            <TraitRow
              key={parameter.id}
              parameter={parameter}
              value={shown[parameter.id] ?? parameter.default}
              unavailable={(value) => (current ? traitUnavailableReason(current, model, parameter.id, value) : null)}
              onChange={(value) => void change(parameter.id, value)}
            />
          ))}
        </Dim>
      )}
      {!hasEffort && !fast && <div style={{ height: 2 }} />}
    </>
  )
}

function CompactResetButton({ disabled, tipPriority, onReset }: { disabled: boolean; tipPriority?: number; onReset: () => void }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const ease = [...EASE.out] as [number, number, number, number]
  return (
    <Tip label="Reset effort and model options to defaults" side="top" size={22} priority={tipPriority}>
      <div
        testId="effort-reset"
        role="button"
        aria-label="Reset to defaults"
        tabIndex={disabled ? -1 : 0}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={() => !disabled && onReset()}
        onKeyDown={(e) => {
          if (!disabled && (e.key === 'enter' || e.key === 'space')) onReset()
        }}
        paintTransform={PATCHED_NATIVE && !REDUCED_MOTION ? { initial: { opacity: 0, scale: 0.9 }, animate: { opacity: 1, scale: 1 }, transition: { duration: DURATION.quick, ease } } : undefined}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 3,
          height: 22,
          paddingLeft: 6,
          paddingRight: 7,
          borderRadius: 11,
          flexShrink: 0,
          cursor: disabled ? 'default' : 'pointer',
          backgroundColor: hover && !disabled ? t.buttonSecondaryHover : ink(t, 0.05),
          ...(disabled ? { opacity: 0.45 } : {}),
        }}
      >
        <Icon source={G.reset} size={11} color={hover && !disabled ? t.text : t.textSecondary} style={{ pointerEvents: 'none' }} />
        <Label size={11} weight={500} lineHeight={14} color={hover && !disabled ? t.text : t.textSecondary} style={{ pointerEvents: 'none' }}>
          Reset
        </Label>
      </div>
    </Tip>
  )
}

function CompactFastButton({
  active,
  disabled,
  reason,
  tipPriority,
  onToggle,
}: {
  active: boolean
  disabled: boolean
  reason?: string | null
  tipPriority?: number
  onToggle: () => void
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const fastColors = fastModeStyle(dark)
  const [hover, setHover] = useState(false)
  const prevActive = useRef(active)
  const [igniteGen, setIgniteGen] = useState(0)
  useEffect(() => {
    if (active && !prevActive.current) setIgniteGen((g) => g + 1)
    prevActive.current = active
  }, [active])
  const tipLabel = reason ?? (active ? 'Fast mode active — click to switch back to standard speed' : 'Fast mode — prioritize response speed')
  const ease = [...EASE.out] as [number, number, number, number]
  return (
    <Tip label={tipLabel} side="top" size={22} priority={tipPriority}>
      <div
        testId="fast-toggle"
        role="switch"
        aria-checked={active}
        aria-label={active ? 'Turn off fast mode' : 'Turn on fast mode'}
        tabIndex={disabled ? -1 : 0}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={() => !disabled && onToggle()}
        onKeyDown={(e) => {
          if (!disabled && (e.key === 'enter' || e.key === 'space')) onToggle()
        }}
        paintTransform={
          PATCHED_NATIVE && !REDUCED_MOTION && igniteGen > 0
            ? {
                generation: igniteGen,
                retain: true,
                origin: [0.5, 0.5],
                initial: { scale: 1, rotate: 0 },
                keyframes: [
                  { offset: 0.3, scale: 1.24, rotate: -10 },
                  { offset: 0.7, scale: 0.94, rotate: 5 },
                ],
                animate: { scale: 1, rotate: 0 },
                transition: { duration: 0.34, ease },
              }
            : undefined
        }
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 24,
          height: 22,
          borderRadius: 7,
          borderWidth: 1,
          flexShrink: 0,
          cursor: disabled ? 'default' : 'pointer',
          borderColor: active ? fastColors.border : hover && !disabled ? ink(t, 0.14) : ink(t, 0.08),
          backgroundColor: active ? fastColors.bg : hover && !disabled ? t.buttonSecondaryHover : 'transparent',
          ...(disabled ? { opacity: 0.4 } : {}),
        }}
      >
        <Icon source={active ? G.bolt : G.boltOutline} size={13} color={active ? fastColors.accent : hover && !disabled ? t.text : t.textSecondary} style={{ pointerEvents: 'none' }} />
      </div>
    </Tip>
  )
}

function UltraCodePill({
  active,
  disabled,
  peakStyle,
  peakLabel,
  fallbackLabel,
  tipPriority,
  onClick,
}: {
  active: boolean
  disabled: boolean
  peakStyle: EffortTierStyle
  peakLabel: string
  fallbackLabel: string
  tipPriority?: number
  onClick: () => void
}) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const loop = useLoopRunning(active && PATCHED_NATIVE && !REDUCED_MOTION)
  const tip = active
    ? `UltraCode active (${peakLabel}) — click to return to ${fallbackLabel}`
    : `Engage UltraCode (${peakLabel}) — maximum reasoning depth`
  return (
    <Tip label={tip} side="top" size={22} priority={tipPriority}>
      <div
        ref={(el) => {
          loop.ref.current = el
        }}
        testId="effort-ultracode"
        role="button"
        aria-pressed={active}
        aria-label={active ? `Disable UltraCode (${peakLabel})` : `Enable UltraCode (${peakLabel})`}
        tabIndex={disabled ? -1 : 0}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={() => !disabled && onClick()}
        onKeyDown={(e) => {
          if (!disabled && (e.key === 'enter' || e.key === 'space')) onClick()
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          height: 22,
          paddingLeft: 7,
          paddingRight: 8,
          borderRadius: 11,
          borderWidth: 1,
          flexShrink: 0,
          cursor: disabled ? 'default' : 'pointer',
          borderColor: active ? peakStyle.pillBorder : hover && !disabled ? ink(t, 0.16) : ink(t, 0.1),
          ...(active
            ? {
                background: {
                  type: 'linear-gradient',
                  angle: 90,
                  stops: [
                    { color: peakStyle.pillBg, position: 0 },
                    { color: peakStyle.pillBgEnd, position: 1 },
                  ],
                },
              }
            : { backgroundColor: hover && !disabled ? t.buttonSecondaryHover : 'transparent' }),
          ...(disabled ? { opacity: 0.45 } : {}),
        }}
      >
        <div
          {...(active && PATCHED_NATIVE && !REDUCED_MOTION && loop.running ? { paintAnimation: { kind: 'hue' as const, cycleMs: 2800 } } : {})}
          style={{ display: 'flex', width: 12, height: 12, alignItems: 'center', justifyContent: 'center', pointerEvents: 'none', flexShrink: 0 }}
        >
          <Icon
            source={G.spark}
            size={12}
            color={active ? peakStyle.accent : hover && !disabled ? peakStyle.accent : t.textSecondary}
            style={{ pointerEvents: 'none' }}
          />
        </div>
        <Label size={11} weight={600} lineHeight={14} color={active ? peakStyle.accent : hover && !disabled ? t.text : t.textSecondary} style={{ pointerEvents: 'none' }}>
          UltraCode
        </Label>
      </div>
    </Tip>
  )
}

interface TierBurstState {
  gen: number
  targetAt: number
  intensity: number
  peak: boolean
  style: EffortTierStyle
}

interface EffortFastControl {
  active: boolean
  disabled: boolean
  reason?: string | null
  onToggle: () => void
}

const SURGE_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1]
const ELASTIC_KICK_EASE: [number, number, number, number] = [0.22, 1.22, 0.36, 1]

/**
 * Effort as a stepped slider with per-tier color themes, UltraCode peak boost,
 * compact Fast mode & Reset actions, tooltips, and compositor-only tier-up
 * burst choreography (shockwave rings, radial plasma sparks, track surge
 * sweep, thumb ignition kick, and badge pop). Stepping down glides calmly.
 */
export function EffortSlider({
  efforts,
  refused,
  value,
  defaultEffort,
  disabled,
  leading,
  trailing,
  fast,
  tipPriority,
  onReset,
  onChange,
  onEscape,
}: {
  onEscape: () => void
  efforts: string[]
  /** Steps the agent refused (#337): dimmed, and committing one is a no-op. */
  refused?: Set<string>
  value: string | null
  defaultEffort?: string | null
  disabled: boolean
  leading?: ReactNode
  trailing?: ReactNode
  fast?: EffortFastControl
  tipPriority?: number
  onReset?: () => void
  onChange: (effort: string) => Promise<boolean>
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const track = useRef<PublicInstance | null>(null)
  const [drag, setDrag] = useState<number | null>(null)
  // Mouse down and up can arrive in one tick, before `drag` re-renders.
  const dragRef = useRef<number | null>(null)
  const [pending, setPending] = useState<{ effort: string; from: string | null } | null>(null)
  const [glide, setGlide] = useState(true)
  const [burst, setBurst] = useState<TierBurstState | null>(null)
  const burstSeq = useRef(0)

  const shown = pending && pending.from === value ? pending.effort : value
  const max = Math.max(1, efforts.length - 1)
  const index = Math.max(0, efforts.indexOf(shown ?? ''))
  const at = drag ?? index / max
  const live = drag === null ? index : Math.round(drag * max)
  const label = efforts[live] ?? efforts[0] ?? 'medium'
  const dark = t.variant === 'dark'
  const span = TRACK - THUMB

  const visual = useMemo(() => effortTierStyle(label, live, efforts.length, dark), [label, live, efforts.length, dark])
  const peakEffort = efforts[efforts.length - 1] ?? label
  const peakStyle = useMemo(() => effortTierStyle(peakEffort, efforts.length - 1, efforts.length, dark), [peakEffort, efforts.length, dark])
  const peakActive = isPeakEffort(efforts, live)
  const rawDefaultIndex = defaultEffort ? efforts.indexOf(defaultEffort) : -1
  const fallbackIndex = rawDefaultIndex >= 0 && rawDefaultIndex < max ? rawDefaultIndex : Math.max(0, max - 1)
  const fallbackEffort = efforts[fallbackIndex] ?? efforts[0] ?? 'medium'

  // Detect strictly upward committed/optimistic notch transitions across click, drag release, keys, and UltraCode.
  const prevCommittedIndex = useRef(index)
  const prevEffortsKey = useRef(efforts.join(','))
  useEffect(() => {
    const effortsKey = efforts.join(',')
    if (effortsKey !== prevEffortsKey.current) {
      prevEffortsKey.current = effortsKey
      prevCommittedIndex.current = index
      setBurst(null)
      return
    }
    const prev = prevCommittedIndex.current
    if (index === prev) return
    prevCommittedIndex.current = index
    if (index > prev && !REDUCED_MOTION) {
      const nextGen = ++burstSeq.current
      const intensity = tierUpIntensity(index, max, index - prev)
      const targetEffort = efforts[index] ?? label
      setBurst({
        gen: nextGen,
        targetAt: index / max,
        intensity,
        peak: isPeakEffort(efforts, index),
        style: effortTierStyle(targetEffort, index, efforts.length, dark),
      })
    } else if (index < prev) {
      // Stepping down stays calm and cuts any leftover burst immediately.
      setBurst(null)
    }
  }, [index, efforts, max, dark, label])

  // Fallback cleanup if unpatched addon never fires onMotionComplete.
  useEffect(() => {
    if (!burst || PATCHED_NATIVE) return
    const timer = setTimeout(() => setBurst((cur) => (cur?.gen === burst.gen ? null : cur)), 650)
    return () => clearTimeout(timer)
  }, [burst])

  const ratio = (x: number | undefined) => {
    const bounds = track.current ? renderer?.getElementBounds?.(track.current.id) : null
    if (!bounds || x === undefined) return at
    return Math.min(1, Math.max(0, (x - bounds.x - THUMB / 2) / (bounds.width - THUMB)))
  }
  const commit = async (next: number) => {
    const clamped = Math.min(max, Math.max(0, next))
    const effort = efforts[clamped]!
    if (effort === shown || refused?.has(effort)) return
    setPending({ effort, from: value })
    if (!(await onChange(effort))) setPending(null)
  }

  const ease = [...EASE.out] as [number, number, number, number]
  const slideDuration = REDUCED_MOTION || !glide ? 0 : drag !== null ? 0.065 : burst ? 0.36 : 0.24
  const slideTransition = { duration: slideDuration, ease: drag === null && burst ? ELASTIC_KICK_EASE : SURGE_EASE }
  const held = drag !== null && PATCHED_NATIVE && !REDUCED_MOTION
  const particles = useMemo(() => (burst ? burstParticles(burst.intensity) : []), [burst])
  const burstCenterX = burst ? span * burst.targetAt + THUMB / 2 : 0
  const burstCenterY = THUMB / 2

  return (
    <Dim dimmed={disabled} style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 9, paddingBottom: 10 }}>
      {/* Unified compact header: Left = colored tier pill with tooltip; Right = Reset + Fast icon + UltraCode */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, minHeight: 24, marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexShrink: 1 }}>
          {leading}
          <Tip label={effortDescription(label, peakActive)} side="top" size={24} priority={tipPriority}>
            <div
              testId="effort-tier-badge"
              paintTransform={
                burst && PATCHED_NATIVE && !REDUCED_MOTION
                  ? {
                      generation: burst.gen,
                      retain: true,
                      origin: [0.5, 0.5],
                      initial: { scale: 1, translateY: 0 },
                      keyframes: [{ offset: 0.32, scale: 1.11, translateY: -2 }],
                      animate: { scale: 1, translateY: 0 },
                      transition: { duration: 0.34, ease: SURGE_EASE },
                    }
                  : undefined
              }
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                height: 22,
                paddingLeft: 7,
                paddingRight: 9,
                borderRadius: 11,
                borderWidth: 1,
                borderColor: visual.pillBorder,
                backgroundColor: visual.pillBg,
                minWidth: 0,
              }}
            >
              {peakActive ? (
                <Icon source={G.spark} size={11} color={visual.accent} style={{ flexShrink: 0 }} />
              ) : (
                <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: visual.accent, flexShrink: 0 }} />
              )}
              <SwapOnChange active={label}>
                <Label color={visual.accent} weight={600} size={12} lineHeight={16} style={{ whiteSpace: 'nowrap' }}>
                  {formatEffort(label)}
                </Label>
              </SwapOnChange>
            </div>
          </Tip>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {trailing}
          {onReset && <CompactResetButton disabled={disabled} tipPriority={tipPriority} onReset={onReset} />}
          {fast && <CompactFastButton active={fast.active} disabled={fast.disabled} reason={fast.reason} tipPriority={tipPriority} onToggle={fast.onToggle} />}
          {efforts.length >= 2 && (
            <UltraCodePill
              active={peakActive}
              disabled={disabled}
              peakStyle={peakStyle}
              peakLabel={formatEffort(peakEffort)}
              fallbackLabel={formatEffort(fallbackEffort)}
              tipPriority={tipPriority}
              onClick={() => {
                setGlide(true)
                void commit(peakActive ? fallbackIndex : max)
              }}
            />
          )}
        </div>
      </div>

      <div
        ref={(el) => {
          track.current = el
        }}
        testId="effort-slider"
        role="slider"
        aria-label="Effort"
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={live}
        aria-valuetext={formatEffort(label)}
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : 0}
        onMouseDown={(e) => {
          if (disabled) return
          setGlide(true)
          dragRef.current = ratio(e.x)
          setDrag(dragRef.current)
        }}
        onMouseMove={(e) => {
          if (dragRef.current === null || e.pressedButton !== 0) return
          dragRef.current = ratio(e.x)
          setDrag(dragRef.current)
        }}
        onMouseUp={(e) => {
          if (dragRef.current === null) return
          const next = Math.round(ratio(e.x) * max)
          dragRef.current = null
          setDrag(null)
          void commit(next)
        }}
        onMouseLeave={() => {
          if (dragRef.current === null) return
          const next = Math.round(dragRef.current * max)
          dragRef.current = null
          setDrag(null)
          void commit(next)
        }}
        onKeyDown={(e) => {
          if (e.key === 'escape') {
            onEscape()
            return
          }
          if (disabled) return
          const step = e.key === 'right' || e.key === 'up' ? 1 : e.key === 'left' || e.key === 'down' ? -1 : 0
          if (step || e.key === 'home' || e.key === 'end') {
            setGlide(step > 0 || e.key === 'end')
            void commit(e.key === 'home' ? 0 : e.key === 'end' ? max : index + step)
          }
        }}
        style={{ position: 'relative', height: THUMB, width: TRACK, cursor: disabled ? 'default' : drag !== null ? 'grabbing' : 'grab' }}
      >
        {/* Resting capsule track */}
        <div style={{ position: 'absolute', left: 0, right: 0, top: 2, height: 24, borderRadius: 12, backgroundColor: ink(t, 0.08), pointerEvents: 'none' }} />

        {/* Compositor-translated 2-stop tier gradient fill bar (zero width-layout animation) */}
        <div style={{ position: 'absolute', left: 0, top: 2, width: TRACK, height: 24, borderRadius: 12, overflow: 'hidden', pointerEvents: 'none' }}>
          <div
            paintTransform={PATCHED_NATIVE ? { initial: false, animate: { translateX: -(span * (1 - at)) }, transition: slideTransition } : undefined}
            style={{
              position: 'relative',
              width: TRACK,
              height: 24,
              borderRadius: 12,
              ...(PATCHED_NATIVE ? {} : { marginLeft: -(span * (1 - at)) }),
              background: {
                type: 'linear-gradient',
                angle: 90,
                stops: [
                  { color: visual.fillStart, position: 0 },
                  { color: visual.fillEnd, position: 1 },
                ],
              },
              overflow: 'hidden',
              pointerEvents: 'none',
            }}
          >
            {/* Energy surge wave sweeping across the fill capsule on tier-up */}
            {burst && PATCHED_NATIVE && !REDUCED_MOTION && (
              <div
                paintTransform={{
                  generation: burst.gen,
                  retain: true,
                  initial: { translateX: -96, opacity: 0.92 },
                  animate: { translateX: TRACK + 24, opacity: 0 },
                  transition: { duration: 0.4, ease: SURGE_EASE },
                }}
                style={{ position: 'absolute', top: 0, left: 0, width: 96, height: 24, display: 'flex', pointerEvents: 'none' }}
              >
                <div style={{ width: 48, height: 24, background: { type: 'linear-gradient', angle: 90, stops: [{ color: 'rgba(255,255,255,0)', position: 0 }, { color: burst.style.sparkPrimary, position: 1 }] } }} />
                <div style={{ width: 48, height: 24, background: { type: 'linear-gradient', angle: 90, stops: [{ color: burst.style.sparkPrimary, position: 0 }, { color: 'rgba(255,255,255,0)', position: 1 }] } }} />
              </div>
            )}
          </div>
        </div>

        {/* Notch step dots */}
        {efforts.map((item, i) => (
          <div
            key={item}
            style={{
              position: 'absolute',
              left: THUMB / 2 + (span * i) / max - 2,
              top: 12,
              width: 4,
              height: 4,
              borderRadius: 2,
              backgroundColor: i / max <= at + 0.001 ? 'rgba(255, 255, 255, 0.72)' : ink(t, 0.24),
              opacity: refused?.has(item) ? 0.35 : 1,
              pointerEvents: 'none',
            }}
          />
        ))}

        {/* Custom crazy tier-up shockwaves & radial spark shards (only on upward tier transition) */}
        {burst && !REDUCED_MOTION && (
          <div testId="effort-tier-burst" style={{ position: 'absolute', left: 0, top: 0, width: TRACK, height: THUMB, pointerEvents: 'none' }}>
            {/* Ring 1: razor primary shockwave */}
            <div
              paintTransform={
                PATCHED_NATIVE
                  ? {
                      generation: burst.gen,
                      retain: true,
                      origin: [0.5, 0.5],
                      initial: { scale: 0.5, opacity: 0.95 },
                      animate: { scale: 2.0 + burst.intensity * 0.75, opacity: 0 },
                      transition: { duration: 0.46, ease: SURGE_EASE },
                    }
                  : undefined
              }
              onMotionComplete={(e) => {
                if (e.motionGeneration === burst.gen) setBurst((cur) => (cur?.gen === burst.gen ? null : cur))
              }}
              style={{
                position: 'absolute',
                left: burstCenterX - 18,
                top: burstCenterY - 18,
                width: 36,
                height: 36,
                borderRadius: 18,
                borderWidth: burst.peak ? 2.5 : 2,
                borderColor: burst.style.accent,
                pointerEvents: 'none',
              }}
            />
            {/* Ring 2: delayed blurred outer aura halo */}
            <div
              paintTransform={
                PATCHED_NATIVE
                  ? {
                      generation: burst.gen,
                      retain: true,
                      origin: [0.5, 0.5],
                      initial: { scale: 0.6, opacity: 0.85, blur: 0 },
                      animate: { scale: 2.5 + burst.intensity * 0.85, opacity: 0, blur: 3.5 },
                      transition: { duration: 0.56, delay: 0.055, ease: SURGE_EASE },
                    }
                  : undefined
              }
              style={{
                position: 'absolute',
                left: burstCenterX - 18,
                top: burstCenterY - 18,
                width: 36,
                height: 36,
                borderRadius: 18,
                borderWidth: 2,
                borderColor: burst.style.sparkSecondary,
                boxShadow: { offsetX: 0, offsetY: 0, blurRadius: 8, spreadRadius: 1, color: burst.style.glow },
                pointerEvents: 'none',
              }}
            />
            {/* Radial plasma sparks */}
            {particles.map((p, idx) => (
              <div
                key={idx}
                paintTransform={
                  PATCHED_NATIVE
                    ? {
                        generation: burst.gen,
                        retain: true,
                        origin: [0.5, 0.5],
                        initial: { translateX: 0, translateY: 0, rotate: p.angleDeg, scale: 0.3, opacity: 0 },
                        keyframes: [
                          { offset: 0.24, translateX: p.dx * 0.45, translateY: p.dy * 0.45, rotate: p.angleDeg, scale: p.peakScale, opacity: 1 },
                        ],
                        animate: { translateX: p.dx, translateY: p.dy, rotate: p.angleDeg + 10, scale: 0.15, opacity: 0 },
                        transition: { duration: 0.44 + burst.intensity * 0.08, delay: p.delay, ease: SURGE_EASE },
                      }
                    : undefined
                }
                style={{
                  position: 'absolute',
                  left: burstCenterX - p.width / 2,
                  top: burstCenterY - p.height / 2,
                  width: p.width,
                  height: p.height,
                  borderRadius: p.height / 2,
                  backgroundColor: p.secondary ? burst.style.sparkSecondary : burst.style.sparkPrimary,
                  pointerEvents: 'none',
                }}
              />
            ))}
          </div>
        )}

        {/* Compositor-translated thumb with ignition kick & jewel tier core */}
        <div
          paintTransform={PATCHED_NATIVE ? { initial: false, animate: { translateX: span * at }, transition: slideTransition } : undefined}
          style={{ position: 'absolute', top: 0, left: PATCHED_NATIVE ? 0 : span * at, width: THUMB, height: THUMB, pointerEvents: 'none' }}
        >
          <div
            paintTransform={
              PATCHED_NATIVE && !REDUCED_MOTION
                ? burst
                  ? {
                      generation: burst.gen,
                      retain: true,
                      origin: [0.5, 0.5],
                      initial: { scale: 1, rotate: 0 },
                      keyframes: [
                        { offset: 0.28, scale: 1.24, rotate: -6 },
                        { offset: 0.62, scale: 0.94, rotate: 3 },
                      ],
                      animate: { scale: 1, rotate: 0 },
                      transition: { duration: 0.38, ease: SURGE_EASE },
                    }
                  : { initial: false, origin: [0.5, 0.5], animate: { scale: held ? 1.08 : 1, rotate: 0 }, transition: { duration: held ? 0.18 : DURATION.quick, ease } }
                : undefined
            }
            style={{ position: 'relative', width: THUMB, height: THUMB }}
          >
            {/* Under-thumb tier-colored halo */}
            <div
              paintTransform={PATCHED_NATIVE && !REDUCED_MOTION ? { initial: false, animate: { opacity: held || burst ? 1 : 0.45 }, transition: { duration: held ? 0.18 : DURATION.quick, ease } } : undefined}
              style={{ position: 'absolute', left: 0, top: 0, width: THUMB, height: THUMB, borderRadius: THUMB / 2, boxShadow: { offsetX: 0, offsetY: 2, blurRadius: 10, spreadRadius: 1, color: visual.glow }, pointerEvents: 'none' }}
            />
            {/* Crisp white capsule knob with centered tier reactor jewel */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: THUMB,
                height: THUMB,
                borderRadius: THUMB / 2,
                backgroundColor: '#ffffff',
                boxShadow: { offsetX: 0, offsetY: 1, blurRadius: 3, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.22)' },
                pointerEvents: 'none',
              }}
            >
              <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: visual.accent, pointerEvents: 'none' }} />
            </div>
          </div>
        </div>
      </div>
    </Dim>
  )
}

/** One trait other than effort and fast mode: "Label  value >" opening its values. */
function TraitRow({
  parameter,
  value,
  unavailable,
  onChange,
}: {
  parameter: ModelParameter
  value: string
  unavailable: (value: string) => string | null
  onChange: (value: string) => void
}) {
  const t = useTheme()
  const labelOf = (item: string) => parameter.values.find((entry) => entry.value === item)?.label ?? item
  return (
    <PickerMenu
      side="top"
      align="end"
      label={parameter.label}
      rootStyle={{ width: '100%' }}
      trigger={(open) => (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            height: 32,
            width: '100%',
            minWidth: 0,
            paddingLeft: 8,
            paddingRight: 8,
            borderRadius: ROW_RADIUS,
            ...(open ? { backgroundColor: t.buttonSecondaryHover } : {}),
            hover: { backgroundColor: t.buttonSecondaryHover },
          }}
        >
          <Label color={t.text}>{parameter.label}</Label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
            <Label color={muted(t, 0.7)} truncate>
              {labelOf(value)}
            </Label>
            <Icon name="chevronRight" size={12} color={muted(t, 0.7)} />
          </div>
        </div>
      )}
    >
      {parameter.values.map((entry) => {
        const reason = unavailable(entry.value)
        return (
          <PickerItem key={entry.value} id={entry.value} disabled={!!reason} onSelect={() => onChange(entry.value)}>
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} truncate>
                {entry.label}
              </Label>
              {reason && (
                <Label color={muted(t, 0.7)} size={13}>
                  {reason}
                </Label>
              )}
            </div>
            <CheckMark color={t.text} visible={entry.value === value} />
          </PickerItem>
        )
      })}
    </PickerMenu>
  )
}

// Desktop kit.css account palette (these static CSS tokens are not in buildThemeCssVariables).
const accountDots: Record<string, [string, string]> = { blue: ['#0169cc', '#3386d6'], green: ['#00a240', '#2fbf63'], purple: ['#751ed9', '#b06dff'], pink: ['#c2307a', '#e86aa6'], teal: ['#0f8f86', '#33bfb3'], amber: ['#d97706', '#f5b44a'] }

/** The trigger's lead for an account with a colour: the provider mark with the account's dot hung over it (undefined otherwise: `ModelPicker` then draws the plain mark). */
export function accountLead(kind: ProviderKind, account?: { name: string; color?: string | null } | null): ReactNode | undefined {
  const dot = account?.color ? accountDots[account.color] : undefined
  if (!dot) return undefined
  // The desktop hangs a 6px dot 4px back over the mark (`-ml-1 self-start mt-0.5`) and leaves a 2px slot. A
  // negative margin made the native intrinsic width drop ~36px and clipped the effort and chevron, so the dot is
  // absolutely placed inside a 22px box (mark 14 + gap 6 + slot 2) instead.
  return <AccountMark kind={kind} dot={dot} />
}

function AccountMark({ kind, dot }: { kind: ProviderKind; dot: [string, string] }) {
  const t = useTheme()
  return (
    <div style={{ position: 'relative', display: 'flex', width: 22, height: 14, flexShrink: 0, pointerEvents: 'none' }}>
      <ProviderMark kind={kind} size={14} />
      <div style={{ position: 'absolute', left: 16, top: 2, width: 6, height: 6, borderRadius: 3, backgroundColor: dot[t.variant === 'dark' ? 1 : 0] }} />
    </div>
  )
}

/** `ComposerModelTriggerLabel`: account, model, qualifier, bolt, effort, traits. The mark leads and the chevron trails, both drawn by the `PickerChip`. */
export function ModelTriggerLabel({
  account,
  model,
  qualifier,
  fast,
  effort,
  traits,
}: {
  account?: { name: string; color?: string | null } | null
  model: string
  qualifier: string | null
  fast: boolean
  /** The thinking level, shown with its tier tint after the model name. */
  effort?: string | null
  traits: string[]
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const fit = useFooterFit()
  const tierId = effort ? resolveEffortTier(effort, 2, 5) : null
  const tierStyle = effort ? effortTierStyle(effort, 2, 5, dark) : null
  const fastColors = fastModeStyle(dark)
  return (
    <div testId="model-label" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexShrink: 1, overflow: 'hidden' }}>
      {account && fit.labels && <Label color={t.textSecondary} lineHeight={16} style={{ maxWidth: 96, flexShrink: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{account.name}</Label>}
      {/* `min-w-0 truncate`: the name takes the shrinking, and goes below 360px. */}
      {fit.model && (
        <Label color={t.text} lineHeight={16} truncate>
          {model}
        </Label>
      )}
      {qualifier && fit.labels && (
        <Label color={t.textSecondary} lineHeight={16} style={{ flexShrink: 0 }}>
          {qualifier}
        </Label>
      )}
      {fast && <Icon source={G.bolt} size={14} color={fastColors.accent} />}
      {effort && tierStyle && fit.effort && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
          {tierId === 'ultracode' && <Icon source={G.spark} size={11} color={tierStyle.accent} />}
          <Label color={tierStyle.accent} size={12} weight={tierId === 'ultracode' || tierId === 'xhigh' ? 600 : 500} lineHeight={16} style={{ flexShrink: 0 }}>
            {effort}
          </Label>
        </div>
      )}
      {traits.length > 0 && fit.effort && (
        <Label color={t.textSecondary} lineHeight={16} style={{ flexShrink: 0 }}>
          {traits.join(' · ')}
        </Label>
      )}
    </div>
  )
}

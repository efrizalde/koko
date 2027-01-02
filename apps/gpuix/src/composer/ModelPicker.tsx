// The composer's agent / model / effort panel (`components/koko/ModelPicker.tsx`,
// `ModelPickerTabs.tsx`, `ComposerModelTriggerLabel.tsx`): a panel that opens
// upward from the trigger. A rail on the left lists Favorites and one row per
// agent account (#249); the pane beside it holds a search field, the model list
// (sections, favorites, recents, "Show more"), and the effort card of the
// selected model. The panel keeps one size whichever agent is selected. The pure list logic comes from the shared
// `packages/koko-client/src/models.ts` and the desktop's `lib/accountUi.ts`.
import { Working } from '../kit/Working.tsx'
import { PixelRefresh } from '../kit/PixelRefresh.tsx'
import { motion, useGpuix, type PublicInstance } from '@gpuix/react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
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
  modelSections,
  parameterSwitch,
  rememberModel,
  selectedVariant,
  selectorEffort,
  toggleFavoriteModel,
  traitUnavailableReason,
  traitValues,
  type FavoriteModel,
  type ModelSection,
  searchModels,
} from '../../../../packages/koko-client/src/models.ts'
import type {
  AccountSummary,
  AcpAgentSummary,
  ModelParameter,
  PickerRefusals,
  ProviderInstance,
  ProviderKind,
  ProviderModel,
  ProviderStatus,
} from '../../../../packages/koko-client/src/types.ts'
import { selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'
import { NO_REFUSALS, isRefusedModel, modelOffered, offerableEfforts, refusedEffortsFor } from '../../../../packages/koko-client/src/pickerRefusals.ts'
import { effortStatus, effortStatusLine } from '../../../../packages/koko-client/src/effortStatus.ts'
import { Icon } from '../icons.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { Tip } from '../nav/overlay.tsx'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { withAlpha } from '../kit/Switch.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { SpinIcon } from '../kit/Spin.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { useFooterFit } from './footerWidth.tsx'
import { modelPickerSpoken } from './modelPickerSpoken.ts'
import { modelNameIn } from './modelName.ts'
import { ModelRail, RAIL_WIDTH } from './ModelRail.tsx'
import { observeElementBounds } from '../native/layout.ts'
import { G } from './glyphs.ts'
import { CheckMark, muted, PickerItem, PickerMenu, PopupLayer, PopupPresence, popoverStyle } from './Menu.tsx'
import { EASE } from '../motion/kit.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { Dim } from './motion.tsx'
import { patch, useComposer } from './store.ts'
import { compareKey, type CompareSelection } from './compare.ts'
import { effortRange } from './effortStep.ts'
import { isPrimary } from '../platform/keys.ts'
import { showDialog } from '../dialogs/store.ts'
import { halo, planets, trails, ULTRA_AURA_REST, ultraSky, ultraSurge, universe, type SkyLayerStyle } from './effortSky.ts'
import {
  burstParticles,
  effortDescription,
  effortTierStyle,
  fastModeStyle,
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
const TRACK = PANE_WIDTH - 24
const BAR = { height: 32, borderRadius: 16 }
const THUMB = 26
const INSET = (BAR.height - THUMB) / 2
const SPAN = TRACK - BAR.height
const ROW_RADIUS = 6.4
/** Row heights in the list: a plain row, a row with its description line (4 + 18 + 17 + 4), a section header. */
const ROW_HEIGHT = 28
const DESCRIBED_ROW_HEIGHT = 43
const HEADER_HEIGHT = 35
/** The list's top and bottom padding. */
const LIST_PAD = 4
/** The list's height until its layout is read: the pane less the search field, two dividers and a one-slider footer. */
const LIST_FALLBACK = 250

function sameAccount(a: ProviderInstance, b: ProviderInstance) {
  return a.kind === b.kind && a.instance === b.instance
}

function sameAgent(a: ProviderInstance, b: ProviderInstance) {
  return a.kind === b.kind && (a.kind !== 'acp' || a.instance === b.instance)
}

type Row =
  | { kind: 'model'; key: string; account: ProviderInstance; model: ProviderModel; showBackend: boolean; disabled?: boolean }
  | { kind: 'default'; key: string; account: ProviderInstance; label: string; detail: string }
  | { kind: 'more'; key: string; section: string; hidden: number }
  | { kind: 'custom'; key: string; id: string; disabled?: boolean }

type Block = { key: string; label: string | null; icon?: ProviderKind; rows: Row[] }

/** One item of the virtual list (#218): a section header or a row. */
type ListEntry = { kind: 'header'; key: string; block: Block } | { kind: 'row'; key: string; row: Row }

interface RowCursor {
  readonly key: string | undefined
  move(key: string | null): void
  sync(rows: Row[], fallback?: string): void
  subscribe(key: string, notify: () => void): () => void
}

function createRowCursor(initial?: string): RowCursor {
  let requested: string | null = null
  let active = initial
  const listeners = new Map<string, () => void>()
  const highlight = (key?: string) => {
    if (key === active) return
    const previous = active
    active = key
    if (previous) listeners.get(previous)?.()
    if (active) listeners.get(active)?.()
  }
  return {
    get key() { return active },
    move(key: string | null) {
      requested = key
      highlight(key ?? initial)
    },
    sync(rows: Row[], fallback?: string) {
      initial = fallback
      highlight(requested && rows.some((row) => row.key === requested) ? requested : fallback)
    },
    subscribe(key: string, notify: () => void) {
      listeners.set(key, notify)
      return () => { listeners.delete(key) }
    },
  }
}

export interface ModelPickerProps {
  /** The thread runs on another machine: its tabs list only the agents installed there and mark the signed-out ones. */
  machineName?: string
  provider: ProviderInstance
  providers: ProviderStatus[]
  model?: string | null
  effort?: string | null
  /** Scopes the remembered Favorites tab to this chat. */
  chatKey?: string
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
  acpAgents?: AcpAgentSummary[]
  accountFollowsDefaults?: boolean
  /** The thread already ran and keeps its account whatever the defaults become (`keepsAccount`). */
  accountKept?: boolean
  accountInstance?: string
  onAccountChange?: (instance: string | null) => Promise<boolean>
  onReload: () => void
  /** The daemon's refusal memory for a configuration (#337), re-read when the panel opens and after a failed pick. */
  loadRefusals?: (provider: ProviderInstance) => Promise<PickerRefusals>
  onBrowseCatalog?: (provider: ProviderInstance, force: boolean) => Promise<ProviderStatus>
  /** Alternate trigger for a labeled form field. */
  trigger?: (open: boolean) => ReactNode
  /** The trigger's label (`ComposerModelTriggerLabel`). */
  label: (color: string) => ReactNode
  /** The trigger's lead where the provider mark is not enough (the account dot over the mark); defaults to the mark. */
  lead?: ReactNode
  /** Full account name when the composer shows only the coloured dot. */
  accountTip?: string
  /** Where the panel opens; the composer's opens upward. */
  side?: 'top' | 'bottom'
  /** The panel's layer; one inside a dialog sits above the dialog's (`nav/overlay.tsx`). */
  priority?: number
  /** Model comparison (#42), new-thread picker only: shift-click (or Shift+Enter) toggles a route in
   *  the set without closing; the footer names how many runs sending will start. Absent hides it. */
  compare?: {
    selected: readonly CompareSelection[]
    onToggle: (selection: CompareSelection) => void
    onClear: () => void
  }
}

export function ModelPicker(props: ModelPickerProps) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const [open, setOpen] = useState(false)
  const [instantClose, setInstantClose] = useState(false)
  // A reopen can interrupt the exit. Keep the animated surface, but start a fresh
  // search on the committed provider instead of reusing the dismissed preview.
  const panelSession = useRef(0)
  const favoriteSource = useRef<string | null>(null)
  const pressedWhileOpen = useRef(false)
  const dismissedByOutside = useRef(false)
  const triggerRef = useRef<PublicInstance | null>(null)
  const enabled = props.canPickModel || props.canPickProvider || props.canReload
  const fit = useFooterFit()
  const onOpenChangeRef = useRef(props.onOpenChange)
  onOpenChangeRef.current = props.onOpenChange
  useEffect(() => { if (open && instantClose) setInstantClose(false) }, [open, instantClose])
  useEffect(() => {
    if (!props.onRegisterOpen || !enabled) return
    return props.onRegisterOpen(() => {
      setOpen(true)
      onOpenChangeRef.current?.(true)
    })
  }, [props.onRegisterOpen, enabled])
  const close = (instant = false) => {
    panelSession.current++
    setOpen(false)
    props.onOpenChange?.(false)
    setInstantClose(instant)
    if (triggerRef.current) renderer?.focusElement?.(triggerRef.current.id)
  }
  const trigger = (
    <div
      ref={(el) => {
        triggerRef.current = el
      }}
      testId="model-picker"
      aria-label={props.accountTip ? [props.accountTip, props.model, props.effort].filter(Boolean).join(', ') : undefined}
      aria-expanded={open}
      onKeyDown={props.trigger ? e => {
        if (enabled && (e.key === 'enter' || e.key === 'space' || e.key === 'down')) {
          e.preventDefault()
          setOpen(true)
          props.onOpenChange?.(true)
        }
      } : undefined}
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
      {props.trigger ? props.trigger(open) : <PickerChip bare truncate motion="modelPicker" open={open} disabled={!enabled} chevron={enabled && fit.model} {...(props.lead ? { lead: props.lead } : { mark: props.provider.kind })}>
        {props.label(t.text)}
      </PickerChip>}
    </div>
  )
  return (
    <div style={{ display: 'flex', position: 'relative', minWidth: 0, flexShrink: 1, ...(props.trigger ? { flexDirection: 'column' } : {}) }}>
      {props.accountTip ? (
        // Centre on the mark. In icon-only mode it sits directly below Send, so clear the input row.
        <Tip label={props.accountTip} size={30} sideOffset={fit.model ? 4 : 46} disabled={open} rootStyle={{ minWidth: 0, flexShrink: 1 }}>{trigger}</Tip>
      ) : trigger}
      <PopupPresence instant={instantClose}>{open && (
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
          <ModelPickerPanel key={panelSession.current} {...props} close={close}
            fromFavorites={favoriteSource.current === (props.chatKey ?? '')}
            rememberSource={(starred) => { favoriteSource.current = starred ? props.chatKey ?? '' : null }} />
        </PopupLayer>
      )}</PopupPresence>
    </div>
  )
}

function ModelPickerPanel({
  provider,
  providers,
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
  acpAgents,
  accountFollowsDefaults,
  accountKept,
  accountInstance,
  onAccountChange,
  onReload,
  loadRefusals,
  onBrowseCatalog,
  machineName,
  priority,
  compare,
  close,
  fromFavorites,
  rememberSource,
}: ModelPickerProps & {
  close: (instant?: boolean) => void
  fromFavorites: boolean
  rememberSource: (starred: boolean) => void
}) {
  const tipPriority = (priority ?? 1) + 1
  const t = useTheme()
  const { renderer } = useGpuix()
  const inputRef = useRef<PublicInstance | null>(null)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Record<string, number>>({})
  const [view, setView] = useState<'all' | 'favorites'>(fromFavorites ? 'favorites' : 'all')
  const [staged, setStaged] = useState<{ model?: string; effort?: string }>()
  const [browse, setBrowse] = useState<(ProviderInstance & { pinAccount?: boolean; status?: ProviderStatus; loading?: boolean }) | null>(null)
  const favorites = useComposer((d) => d.favorites)
  const recents = useComposer((d) => d.recents)
  const showFavorites = view === 'favorites'

  const listedProviders = useMemo(() => selectableProviders(providers, provider.kind), [providers, provider.kind])
  const preview = canPickProvider && browse && !sameAgent(browse, provider) ? browse : null
  const viewed = preview ?? provider
  const model = preview ? staged?.model : committedModel
  const effort = preview ? staged?.effort : committedEffort
  const status = preview?.status ?? listedProviders.find((item) => item.kind === viewed.kind)
  const catalogLoading = preview ? !!preview.loading : loading
  const canReloadCatalog = preview ? !!onBrowseCatalog && (status?.supports_model_switch || preview.kind === 'acp') : canReload || (viewed.kind === 'acp' && !!status?.available)
  const catalog = useMemo(() => status?.models ?? [], [status?.models])
  const current = useMemo(() => model ? findModel(catalog, model) : catalog.find((item) => item.is_default), [catalog, model])
  const selectedId = model ? current?.id ?? model : ''
  const multiBackend = useMemo(() => catalogBackends(catalog).length > 1, [catalog])
  const sections = useMemo(() => modelSections(catalog), [catalog])
  const large = catalog.length > MODEL_FLAT_LIMIT
  const agentName = viewed.kind === 'acp'
    ? acpAgents?.find((item) => item.instance === viewed.instance)?.name
      ?? accounts.find((item) => item.provider.kind === 'acp' && item.provider.instance === viewed.instance)?.name
      ?? preview?.status?.display_name
      ?? PROVIDER_LABEL[viewed.kind]
    : status?.display_name ?? PROVIDER_LABEL[viewed.kind]
  const effortValue = effort ?? selectorEffort(current, model) ?? current?.default_effort ?? null
  const search = query.trim()
  const results = useMemo(() => (search && !showFavorites ? searchModels(catalog, search) : []), [catalog, search, showFavorites])

  const tabs = useMemo(
    () =>
      pickerTabs({
        agents: listedProviders,
        accounts,
        current: { kind: viewed.kind, instance: preview?.instance ?? accountInstance ?? provider.instance },
        canPickProvider,
        starredView: showFavorites,
        ...(machineName ? { machineName } : {}),
        ...(acpAgents ? { acpAgents } : {}),
      }),
    [accountInstance, accounts, acpAgents, canPickProvider, listedProviders, machineName, viewed.kind, preview?.instance, provider.instance, showFavorites],
  )

  // Refusal memory (#337): re-read when the panel opens, when the viewed
  // agent changes, and after a pick the agent refuses, so a refused value
  // stops being offered without any visible churn when nothing was refused.
  const [refusalsByKey, setRefusalsByKey] = useState<Record<string, PickerRefusals>>({})
  const refusalsSeq = useRef(0)
  const refusalsFor = useCallback(
    ({ kind, instance }: ProviderInstance): PickerRefusals => refusalsByKey[`${kind}:${instance}`] ?? NO_REFUSALS,
    [refusalsByKey],
  )
  const refreshRefusals = useCallback(
    (targets: ProviderInstance[]) => {
      if (!loadRefusals || !targets.length) return
      const seq = ++refusalsSeq.current
      for (const target of targets) {
        void loadRefusals(target).then((refusals) => {
          if (seq !== refusalsSeq.current) return
          const key = `${target.kind}:${target.instance}`
          setRefusalsByKey((old) => !old[key] && !refusals.models?.length && !refusals.efforts?.length ? old : { ...old, [key]: refusals })
        })
      }
    },
    [loadRefusals],
  )
  const onPickFailed = useCallback(() => refreshRefusals([viewed]), [refreshRefusals, viewed])
  const currentIdFor = (account: ProviderInstance) => (sameAccount(account, provider) && !preview ? selectedId : null)
  const offeredModels = (account: ProviderInstance, items: ProviderModel[]) => {
    const refusals = refusalsFor(account)
    if (!refusals.models?.length) return items
    const current = currentIdFor(account)
    return items.filter((item) => modelOffered(refusals, item.id, current))
  }
  const catalogFavorites = useMemo(() => {
    const matches = new Map<ProviderModel, FavoriteModel>()
    if (showFavorites || !favorites.length) return matches
    const own = favorites.filter((f) => f.kind === viewed.kind && (f.instance ?? 'default') === viewed.instance)
    if (own.length) {
      for (const item of catalog) {
        const favorite = own.find((f) => favoriteMatches(f, item))
        if (favorite) matches.set(item, favorite)
      }
    }
    return matches
  }, [catalog, favorites, viewed.kind, viewed.instance, showFavorites])
  const favoriteGroups = useMemo(() => {
    if (!showFavorites) return []
    return tabs.flatMap((tab) => {
      if (tab.type !== 'account' || tab.disabled || tab.notSetUp || tab.needsSignIn) return []
      const { kind, instance } = tab
      const account = { kind, instance }
      if (!canPickProvider && !sameAccount(account, provider)) return []
      const item = listedProviders.find((item) => item.kind === kind)
      if (!item) return []
      const starred = new Map<string, ProviderModel>()
      for (const f of favorites) {
        if (f.kind !== item.kind || (f.instance ?? 'default') !== instance) continue
        const entry = item.models?.find((model) => favoriteMatches(f, model)) ?? { id: f.id, display_name: f.id }
        if (!starred.has(entry.id)) starred.set(entry.id, entry)
      }
      if (!starred.size) return []
      const label = kind === 'acp' ? tab.name : tab.multi ? `${item.display_name} · ${tab.name}` : item.display_name
      return [{ account, label, models: [...starred.values()], backends: catalogBackends(item.models ?? []).length > 1 }]
    })
  }, [showFavorites, tabs, listedProviders, provider.kind, provider.instance, canPickProvider, favorites])

  useEffect(() => {
    refreshRefusals(showFavorites ? favoriteGroups.map((group) => group.account) : [viewed])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshRefusals, viewed.kind, viewed.instance, showFavorites, favoriteGroups])

  const blocks = useMemo<Block[]>(() => {
    const modelRow = (section: string, item: ProviderModel, showBackend = false, account: ProviderInstance = viewed): Row => ({
      kind: 'model',
      key: `${section}:${account.kind}:${account.instance}:${item.id}`,
      account,
      model: item,
      showBackend,
      // The current model stays visible when refused, shown disabled.
      disabled: isRefusedModel(refusalsFor(account), item.id) && item.id === currentIdFor(account),
    })
    if (showFavorites) {
      const out: Block[] = []
      for (const { account, label, models, backends } of favoriteGroups) {
        const shown = offeredModels(account, search ? searchModels(models, search) : models)
        if (!shown.length) continue
        out.push({ key: `favorites:${account.kind}:${account.instance}`, label, icon: account.kind, rows: shown.map((entry) => modelRow('favorites', entry, backends, account)) })
      }
      return out
    }
    if (search) {
      const shown = offeredModels(viewed, results).slice(0, SEARCH_RESULT_LIMIT)
      const out: Block[] = []
      const sections: ModelSection<ProviderModel>[] = multiBackend ? modelSections(shown) : [{ key: 'results', label: null, models: shown }]
      for (const section of sections) out.push({ key: section.key, label: section.label, rows: section.models.map((item) => modelRow(section.key, item)) })
      const custom = customModelId(search)
      if (custom && !catalog.some((item) => item.id === custom) && (!results.length || /[/:.@-]/.test(custom)) && modelOffered(refusalsFor(viewed), custom, currentIdFor(viewed)))
        out.push({ key: 'custom', label: null, rows: [{ kind: 'custom', key: 'custom', id: custom, disabled: isRefusedModel(refusalsFor(viewed), custom) }] })
      return out
    }
    const out: Block[] = []
    if (preview && catalog.length === 0 && !catalogLoading && status?.available) {
      out.push({
        key: 'default',
        label: null,
        rows: [{
          kind: 'default',
          key: `default:${viewed.kind}:${viewed.instance}`,
          account: { kind: viewed.kind, instance: viewed.instance },
          label: `Use ${agentName}`,
          detail: 'Agent default model',
        }],
      })
    }
    if (model && !current) out.push({ key: 'current-custom', label: null, rows: [{ kind: 'custom', key: 'current-custom', id: model, disabled: isRefusedModel(refusalsFor(viewed), model) }] })
    const grouped = sections.length > 1
    if (grouped) {
      const starred = offeredModels(viewed, [...catalogFavorites.keys()])
      if (starred.length) out.push({ key: 'starred', label: 'Favorites', rows: starred.map((item) => modelRow('starred', item, multiBackend)) })
      const recent = offeredModels(
        viewed,
        (recents[`${viewed.kind}:${viewed.instance}`] ?? [])
          .map((id) => findModel(catalog, id))
          .filter((item): item is ProviderModel => !!item && !catalogFavorites.has(item))
          .filter((item, index, list) => list.indexOf(item) === index),
      )
      if (recent.length) out.push({ key: 'recent', label: 'Recent', rows: recent.map((item) => modelRow('recent', item, multiBackend)) })
    }
    for (const section of sections) {
      const offered = offeredModels(viewed, section.models)
      const limit = grouped && large ? expanded[section.key] ?? MODEL_SECTION_PREVIEW : offered.length
      const rows: Row[] = offered.slice(0, limit).map((item) => modelRow(section.key, item))
      const hidden = offered.length - limit
      if (hidden > 0) rows.push({ kind: 'more', key: `${section.key}:more`, section: section.key, hidden })
      out.push({ key: section.key, label: section.label, rows })
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentName, catalog, catalogFavorites, catalogLoading, current, expanded, favoriteGroups, large, model, multiBackend, preview, provider.kind, provider.instance, sections, status?.available, viewed.kind, viewed.instance, search, recents, results, showFavorites, refusalsFor])

  // The list fills what the pane leaves it (the footer varies with the model), so it is read back from the layout.
  const [measured, setMeasured] = useState<number | null>(null)
  const listHeight = measured ?? LIST_FALLBACK
  const isSelected = (row: Row) =>
    // With no model pinned the agent runs its default, so that model's row reads as selected.
    !preview && (row.kind === 'model' ? sameAccount(row.account, provider) && (row.model.id === selectedId || (!selectedId && !!row.model.is_default)) : row.kind === 'custom' && row.id === selectedId)
  const rows = useMemo(() => blocks.flatMap((block) => block.rows), [blocks])
  // A refused current value stays visible but cannot be navigated to or picked.
  const navigableRows = useMemo(() => rows.filter((row) => !(row.kind !== 'more' && row.kind !== 'default' && row.disabled)), [rows])
  const initialKey = (search ? navigableRows[0] : navigableRows.find(isSelected) ?? navigableRows[0])?.key
  const [cursor] = useState(() => createRowCursor(initialKey))
  useLayoutEffect(() => cursor.sync(navigableRows, initialKey), [cursor, navigableRows, initialKey])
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
    const { kind, instance } = row.account
    const existing = favoriteForModel(favorites, kind, row.model, instance)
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
    patch((d) => ({ favorites: toggleFavoriteModel(d.favorites, kind, row.model, instance, config) }))
  }

  const pick = async (row: Row, instant = false) => {
    if (busy) return
    if (row.kind === 'default') {
      const saved = await onProviderChange(row.account, { pinAccount: row.account.kind === 'acp' || preview?.pinAccount })
      if (saved) {
        rememberSource(false)
        close(instant)
      }
      return
    }
    if (row.kind !== 'more' && row.disabled) return
    if (row.kind === 'more') {
      setExpanded((value) => ({ ...value, [row.section]: (value[row.section] ?? MODEL_SECTION_PREVIEW) + SECTION_STEP }))
      return
    }
    const target = row.kind === 'model' ? row.model : undefined
    const { kind, instance } = row.kind === 'model' ? row.account : viewed
    const account = { kind, instance }
    const isCurrentAccount = sameAccount(account, provider)
    const keepVariant = row.kind === 'model' ? sameAccount(account, viewed) && row.model.id === selectedId : !!staged?.model
    const held = keepVariant && model ? selectedVariant(target, model) : undefined
    // A favorite restores its stored combination: speed picks the variant,
    // effort wins over carrying the current one. A stored value the model
    // no longer offers, or the agent refused, falls through to the
    // ordinary choice below instead of being sent.
    const favorite = row.kind === 'model' ? favoriteForModel(favorites, kind, row.model, instance) : undefined
    const speedVariant = row.kind === 'model' ? favoriteSpeedVariant(row.model, held?.id ?? row.model.id, favorite) : undefined
    const memory = refusalsFor(account)
    const baseId = row.kind === 'model' ? row.model.id : row.kind === 'custom' ? row.id : undefined
    let id = speedVariant?.id ?? held?.id ?? baseId
    const ultra = ultraParameter(target)
    if (ultra && target && row.kind === 'model' && ultraEnabled(current, model)) {
      const { on } = parameterSwitch(ultra)!
      const next = changeTrait(target, id, ultra.id, on)
      if (next && !traitUnavailableReason(target, id, ultra.id, on) && !isRefusedModel(memory, next.id)) id = next.id
    }
    const variant = selectedVariant(target, id)
    const nextEfforts = variant?.efforts?.length ? variant.efforts : target?.efforts ?? []
    const steps = nextEfforts
    const offeredSteps = offerableEfforts(steps, memory, [variant?.id, target?.id, id], null).steps
    const wantedDefault = variant?.default_effort ?? target?.default_effort ?? undefined
    const previous = preview ? staged?.effort ?? null : isCurrentAccount ? effortValue : null
    const nextEffort = preview && previous && offeredSteps.includes(previous) ? previous :
      favoriteEffort(favorite, offeredSteps) ?? manualEffort(offeredSteps, previous, wantedDefault, steps.length > 0)
    const saved = isCurrentAccount
      ? await onModelChange(id ?? '', nextEffort)
      : await onProviderChange(account, { model: id, effort: nextEffort, pinAccount: showFavorites || preview?.pinAccount })
    if (saved) {
      rememberSource(showFavorites)
      if (id) {
        const key = `${kind}:${instance}`
        patch((d) => ({ recents: { ...d.recents, [key]: rememberModel(d.recents[key] ?? [], row.kind === 'model' ? row.model.id : id) } }))
      }
      close(instant)
    } else {
      // The agent may just have refused this value; re-read its memory so
      // the still-open panel stops offering it.
      refreshRefusals([account])
    }
  }

  const compareKeys = useMemo(() => new Set((compare?.selected ?? []).map(compareKey)), [compare?.selected])
  // Select mode: the compare control (or a first shift-click) turns rows into checkboxes, so a plain click or Enter toggles.
  const [comparing, setComparing] = useState(false)
  const compareActive = !!compare && (comparing || compare.selected.length > 0)
  const clearCompare = () => {
    setComparing(false)
    compare?.onClear()
    focusInput()
  }
  /** Shift-click / Shift+Enter: toggle this row's route in the comparison set; the panel stays open. */
  const toggleCompareRow = (row: Row) => {
    if (!compare || busy) return
    if (row.kind !== 'model' && row.kind !== 'custom') return
    if (row.disabled) return
    const account = row.kind === 'model' ? row.account : viewed
    const target = row.kind === 'model' ? row.model : undefined
    const offered = [...(target?.efforts ?? []), ...(target?.variants ?? []).flatMap((variant) => variant.efforts ?? [])]
    const favorite = row.kind === 'model' ? favoriteForModel(favorites, account.kind, row.model, account.instance) : undefined
    const effort = favoriteEffort(favorite, offered) ??
      (effortValue && offered.includes(effortValue) ? effortValue : target?.default_effort ?? undefined)
    const key = accounts.find((item) => item.provider.kind === account.kind && item.provider.instance === account.instance)?.key
    compare.onToggle({
      provider: account,
      ...(key ? { accountKey: key } : {}),
      pinAccount: account.instance !== 'default' || showFavorites || !!preview?.pinAccount,
      model: row.kind === 'model' ? row.model.id : row.id,
      ...(effort ? { effort } : {}),
    })
  }

  const onKeyDown = (key: string, cmd: boolean, shift = false) => {
    if (key === 'escape') {
      close(true)
      return
    }
    if (cmd && /^[1-9]$/.test(key)) {
      const row = shortcutRows[Number(key) - 1]
      if (row) void pick(row, true)
      return
    }
    if (!navigableRows.length || !(key === 'up' || key === 'down' || key === 'enter' || (cmd && key === 'd'))) return
    const index = navigableRows.findIndex((row) => row.key === cursor.key)
    const activeRow = navigableRows[index]
    if (key === 'down' || key === 'up') {
      const step = key === 'down' ? 1 : -1
      const next = navigableRows[(index + step + navigableRows.length) % navigableRows.length]!.key
      cursor.move(next)
      reveal(next)
    } else if (key === 'enter' && activeRow && (shift || compareActive) && compare) {
      toggleCompareRow(activeRow)
    } else if (key === 'enter' && activeRow) {
      void pick(activeRow, true)
    } else if (key === 'd' && cmd && activeRow?.kind === 'model') {
      star(activeRow)
    }
  }

  const follow = useMemo(
    () => preview ? null : followLine({ accounts, current: { kind: provider.kind, instance: accountInstance ?? provider.instance }, followsDefaults: accountFollowsDefaults, kept: accountKept }),
    [preview, accounts, provider.kind, provider.instance, accountInstance, accountFollowsDefaults, accountKept],
  )

  const focusInput = () => {
    if (inputRef.current) renderer?.focusElement?.(inputRef.current.id)
  }
  const resetList = () => {
    setStaged(undefined)
    setQuery('')
    setExpanded({})
    cursor.move(null)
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
      if (tab.kind === 'acp') void import('../settings/SettingsScreen.tsx').then((m) => m.openSettings({ tab: 'agents', section: 'acp-agents' }))
      else void import('../settings/SettingsScreen.tsx').then((m) => m.openSettingsTab('agents'))
      return
    }
    if (tab.needsSignIn) {
      if (tab.signedOutOn) return
      close()
      // ACP agents configure keys or terminal sign-ins in Settings → Agent providers.
      if (tab.kind === 'acp') void import('../settings/SettingsScreen.tsx').then((m) => m.openSettings({ tab: 'agents', section: 'acp-agents' }))
      // Antigravity's own login is the machine's terminal login: signed in from Accounts, where it is asked for as that.
      else if (tab.kind === 'antigravity' && tab.instance === 'default') void import('../settings/SettingsScreen.tsx').then((m) => m.openSettingsTab('accounts'))
      else showDialog({ kind: 'account', provider: tab.kind, instance: tab.instance })
      return
    }
    if (sameAgent(tab, provider)) {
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
    const pinAccount = tab.kind === 'acp' || tab.multi || undefined
    if (canPickModel) browseCatalog({ ...next, pinAccount })
    else await onProviderChange(next, pinAccount ? { pinAccount: true } : undefined)
    focusInput()
  }

  const divider = <div style={{ height: 1, marginLeft: 12, marginRight: 12, flexShrink: 0, backgroundColor: ink(t, 0.07) }} />

  // Rows keep their React output while their inputs hold (#218): the handlers are stable and call the latest closures.
  const latest = useRef({ pick, star, selectAccountTab, focusInput, close, toggleCompareRow })
  latest.current = { pick, star, selectAccountTab, focusInput, close, toggleCompareRow }
  const onAccount = useCallback((tab: Extract<PickerTab, { type: 'account' }>) => void latest.current.selectAccountTab(tab), [])
  const onStarred = useCallback(() => {
    setView('favorites')
    setBrowse(null)
    setStaged(undefined)
    cursor.move(null)
    latest.current.focusInput()
  }, [cursor])
  const onAddProvider = useCallback(() => {
    latest.current.close()
    showDialog({ kind: 'account' })
  }, [])
  const onRowPick = useCallback((row: Row) => void latest.current.pick(row), [])
  const onRowStar = useCallback((row: Row) => latest.current.star(row), [])
  const onRowToggle = useCallback((row: Row) => latest.current.toggleCompareRow(row), [])
  const renderRow = (row: Row) => {
    const favorite = row.kind !== 'model' ? undefined : showFavorites
      ? favoriteForModel(favorites, row.account.kind, row.model, row.account.instance)
      : catalogFavorites.get(row.model)
    const rowFast = favorite?.speed && row.kind === 'model' ? row.model.parameters?.find(isFastParameter) : undefined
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
        cursor={cursor}
        shortcut={shortcutOf.get(row.key)}
        selected={isSelected(row)}
        compareSelected={compareActive && row.kind !== 'more' && row.kind !== 'default' ? compareKeys.has(compareKey({
          provider: row.kind === 'model' ? row.account : viewed,
          model: row.kind === 'model' ? row.model.id : row.id,
        })) : undefined}
        favorite={!!favorite}
        favoriteDetail={favoriteDetail}
        starUpdates={starUpdates}
        onPick={onRowPick}
        onToggle={compare ? onRowToggle : undefined}
        onStar={onRowStar}
        tipPriority={tipPriority}
      />
    )
  }
  // The empty states and the result cap, after the rows in either list.
  const customAvailable = blocks.some((b) => b.key === 'custom')
  const emptyText = showFavorites
    ? search ? `No favorites match “${search}”` : 'Star a model to keep it here, whichever agent it belongs to.'
    : `No models match “${search}”`
  const modelCount = rows.filter((row) => row.kind === 'model').length
  const spoken = modelPickerSpoken({
    query,
    favorites: showFavorites,
    loading: !showFavorites && catalogLoading && catalog.length === 0,
    count: modelCount,
    total: showFavorites ? modelCount : results.length,
    shown: Math.min(SEARCH_RESULT_LIMIT, results.length),
    custom: customAvailable,
    emptyText,
  })
  const notes: [string, ReactNode][] = []
  if (showFavorites && !rows.length)
    notes.push(['note:favorites', (
      <div style={{ display: 'flex', justifyContent: 'center', paddingLeft: 24, paddingRight: 24, paddingTop: 28, paddingBottom: 28 }}>
        <Label color={muted(t, 0.7)} style={{ textAlign: 'center' }}>
          {emptyText}
        </Label>
      </div>
    )])
  if (!showFavorites && search && results.length === 0 && !customAvailable)
    notes.push(['note:none', (
      <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 24, paddingBottom: 24 }}>
        <Label color={muted(t, 0.7)}>{emptyText}</Label>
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
        {catalogLoading ? <Working label="Loading models" /> : <Label color={muted(t, 0.6)} size={13} lineHeight={17.875} style={{ flexShrink: 1, minWidth: 0 }}>
          {(status?.available && status.unavailable_reason) || `${agentName} didn’t list any models. It uses its own setting until you reload or enter an ID.`}
        </Label>}
      </div>
    )])

  const rail = (
    <ModelRail
      tabs={tabs}
      busy={busy}
      bordered={canPickModel}
      tipPriority={tipPriority}
      onStarred={onStarred}
      onAccount={onAccount}
      onAddProvider={onAddProvider}
    />
  )
  if (!canPickModel) return <div style={{ display: 'flex', flexDirection: 'column', maxHeight: PANEL_HEIGHT }}>{rail}</div>
  return (
    <div style={{ display: 'flex', flexDirection: 'row', height: PANEL_HEIGHT }}>
      {rail}
      <div style={{ display: 'flex', flexDirection: 'column', width: PANE_WIDTH, minWidth: 0, height: '100%' }}>
        <div testId="model-picker-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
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
            // Keep the field's focus wash and caret without outlining an auto-focused popover.
            shell={{ boxShadow: undefined }}
            width="100%"
            value={query}
            onChange={(value) => {
              setQuery(value)
              cursor.move(null)
            }}
            // Escape closes the picker only: marked prevented so the composer's
            // Escape-to-stop (#735) does not take the same press.
            onKeyDown={(e) => { if (e.key === 'escape') e.preventDefault(); onKeyDown(e.key ?? '', isPrimary(e.modifiers), !!e.modifiers?.shift) }}
            // The input consumes Enter as its own submit action; it never reaches onKeyDown.
            onSubmit={() => onKeyDown('enter', false)}
          />
          {compare && (
            <CompareControl
              count={compare.selected.length}
              active={compareActive}
              busy={busy}
              tipPriority={tipPriority}
              onStart={() => { setComparing(true); focusInput() }}
              onClear={clearCompare}
            />
          )}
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
          {divider}
          <ModelFooter
            key={`${viewed.kind}:${viewed.instance}:${preview ? 'browse' : 'selected'}`}
            current={current}
            model={model}
            effort={effort}
            onClose={close}
            fallbackEfforts={status?.supported_efforts}
            busy={busy}
            tipPriority={tipPriority}
            refusals={refusalsFor(viewed)}
            onPickFailed={onPickFailed}
            onModelChange={preview ? async (id, next) => { setStaged({ model: id || undefined, effort: next }); return true } : onModelChange}
            onEffortChange={preview ? async next => { setStaged({ model: model ?? undefined, effort: next }); return true } : onEffortChange}
          />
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
        {loading ? <PixelRefresh /> : <Icon source={G.refresh} size={14} color={hover ? t.text : muted(t, 0.6)} />}
      </div>
    </Tip>
  )
}

/**
 * Model comparison (#42) beside the search field, in place of a hint strip under the list. Idle, one icon whose tip
 * teaches Shift-click; pressed, it starts select mode. Active, a pill counts the runs and its × clears them.
 */
function CompareControl({ count, active, busy, tipPriority, onStart, onClear }: {
  count: number
  active: boolean
  busy: boolean
  tipPriority?: number
  onStart: () => void
  onClear: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const [hover, setHover] = useState(false)
  const [clearHover, setClearHover] = useState(false)
  if (!active) {
    return (
      <Tip label="Compare models · or Shift-click rows" side="bottom" size={28} priority={tipPriority}>
        <div
          testId="model-compare-start"
          role="button"
          aria-label="Compare models: run one prompt on several"
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onClick={() => !busy && onStart()}
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: ROW_RADIUS, flexShrink: 0, cursor: 'pointer', ...(hover && !busy ? { backgroundColor: t.buttonSecondaryHover } : {}) }}
        >
          <Icon source={G.worktree} size={14} color={hover ? t.text : muted(t, 0.6)} style={{ pointerEvents: 'none' }} />
        </div>
      </Tip>
    )
  }
  const summary = count > 1 ? `${count} runs, each in its own worktree` : count === 1 ? 'Add one more model to compare' : 'Click models to compare them'
  return (
    <div testId="model-compare-hint" style={{ display: 'flex', alignItems: 'center', height: 24, paddingLeft: 7, borderRadius: 12, flexShrink: 0, backgroundColor: c.chip.selBg }}>
      <Tip label={summary} side="bottom" priority={tipPriority}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Icon source={G.worktree} size={13} color={c.chip.selFg} style={{ pointerEvents: 'none' }} />
          <Label color={c.chip.selFg} size={12} weight={600} lineHeight={16} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{String(count)}</Label>
        </div>
      </Tip>
      <Tip label="Stop comparing" side="bottom" size={22} priority={tipPriority}>
        <div
          testId="model-compare-clear"
          role="button"
          aria-label="Stop comparing and clear the selection"
          onMouseEnter={() => setClearHover(true)}
          onMouseLeave={() => setClearHover(false)}
          onClick={() => !busy && onClear()}
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 22, height: 22, marginLeft: 1, marginRight: 1, borderRadius: 11, cursor: 'pointer', ...(clearHover && !busy ? { backgroundColor: c.chip.selBg } : {}) }}
        >
          <Icon source={G.x} size={11} color={clearHover ? c.chip.selFg : withAlpha(c.chip.selFg, 0.7)} style={{ pointerEvents: 'none' }} />
        </div>
      </Tip>
    </div>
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
      return a.model === other.model && sameAccount(a.account, other.account) && a.showBackend === other.showBackend && !!a.disabled === !!other.disabled
    }
    case 'default': {
      const other = b as typeof a
      return a.label === other.label && a.detail === other.detail && sameAccount(a.account, other.account)
    }
    case 'more': return a.hidden === (b as typeof a).hidden && a.section === (b as typeof a).section
    case 'custom': return a.id === (b as typeof a).id && !!a.disabled === !!(b as typeof a).disabled
  }
}

interface ModelRowProps {
  row: Row
  cursor: RowCursor
  shortcut?: number
  selected: boolean
  /** In the comparison set (#42); undefined when comparison is not offered here. */
  compareSelected?: boolean
  favorite: boolean
  /** The favorite's stored combination (`High · Fast`), shown quietly beside the name. */
  favoriteDetail?: string
  /** The star updates the favorite's stored effort rather than removing it. */
  starUpdates?: boolean
  tipPriority?: number
  onPick: (row: Row) => void
  onToggle?: (row: Row) => void
  onStar: (row: Row) => void
}

const sameModelRow = (a: ModelRowProps, b: ModelRowProps) =>
  a.cursor === b.cursor && a.shortcut === b.shortcut && a.selected === b.selected && a.compareSelected === b.compareSelected && a.favorite === b.favorite &&
  a.favoriteDetail === b.favoriteDetail && a.starUpdates === b.starUpdates &&
  a.tipPriority === b.tipPriority && a.onPick === b.onPick && a.onToggle === b.onToggle && a.onStar === b.onStar && sameRowData(a.row, b.row)

/** `PickerRow`: the selected model keeps a soft fill; the trailing edge holds ⌘N and the star. */
const ModelRow = memo(function ModelRow({
  row,
  cursor,
  shortcut,
  selected,
  compareSelected,
  favorite,
  favoriteDetail,
  starUpdates,
  tipPriority,
  onPick,
  onToggle,
  onStar,
}: ModelRowProps) {
  const t = useTheme()
  const starClicked = useRef(false)
  const subscribe = useCallback((notify: () => void) => cursor.subscribe(row.key, notify), [cursor, row.key])
  const active = useSyncExternalStore(subscribe, () => cursor.key === row.key)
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
      <div onMouseMove={() => cursor.move(row.key)} onClick={() => onPick(row)} style={{ ...base, height: ROW_HEIGHT }}>
        <Label color={muted(t, 0.6)} truncate>{`Show ${Math.min(row.hidden, SECTION_STEP)} more`}</Label>
      </div>
    )
  }
  let title: string
  let detail: string | null = null
  let description: string | null = null
  if (row.kind === 'default') {
    title = row.label
    detail = row.detail
  } else if (row.kind === 'custom') {
    title = row.id
    detail = disabled ? 'Not available for this agent' : selected ? 'Custom ID' : 'Use as model ID'
  } else {
    title = modelNameIn([row.model], row.model.id)
    description = disabled ? 'Not available for this agent' : row.model.description ?? null
    detail = disabled ? null : [favoriteDetail, row.showBackend && row.model.provider ? backendLabel(row.model.provider) : null].filter(Boolean).join(' · ') || null
  }
  return (
    <div
      testId={row.kind === 'model' ? `model-row-${row.model.id}` : `model-row-${row.kind}`}
      onMouseMove={() => !active && cursor.move(disabled ? null : row.key)}
      onClick={(e) => {
        if (starClicked.current) {
          starClicked.current = false
          return
        }
        if (onToggle && (e.modifiers?.shift || compareSelected !== undefined)) {
          onToggle(row)
          return
        }
        onPick(row)
      }}
      style={{ ...base, ...(description ? { minHeight: 38, paddingTop: 4, paddingBottom: 4 } : { height: ROW_HEIGHT }) }}
    >
      {compareSelected !== undefined && <CompareBox checked={compareSelected} testId={compareSelected ? `model-compare-check-${row.kind === 'model' ? row.model.id : row.kind}` : undefined} />}
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          <Label color={t.text} lineHeight={18} truncate>
            {title}
          </Label>
          {row.kind === 'model' && row.model.is_default && <DefaultTag testId={`model-default-tag-${row.model.id}`} />}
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
            role="button"
            aria-label={favorite ? `Remove ${title} from favorites` : `Pin ${title} to favorites`}
            aria-pressed={favorite}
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
              cursor: 'pointer',
              hover: { backgroundColor: ink(t, 0.08) },
            }}
          >
            <Icon source={favorite ? G.starFilled : G.star} size={14} color={favorite ? t.v('--color-accent-yellow') : active ? t.textSecondary : t.textTertiary} style={{ pointerEvents: 'none' }} />
          </div>
        </Tip>
      )}
    </div>
  )
}, sameModelRow)

/** The model the agent runs when none is pinned: a quiet outlined tag after its name. */
function DefaultTag({ testId }: { testId?: string }) {
  const t = useTheme()
  return (
    <div testId={testId} style={{ display: 'flex', alignItems: 'center', alignSelf: 'center', height: 16, paddingLeft: 5, paddingRight: 5, borderRadius: 4, flexShrink: 0,
      boxShadow: { offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1, color: ink(t, 0.14), inset: true } }}>
      <Label color={muted(t, 0.65)} size={11} weight={500} lineHeight={14}>Default</Label>
    </div>
  )
}

/** Select mode's leading checkbox, in the kit checkbox's colours (`kit/Checkbox.tsx`): an ink ring, or the accent with a white tick.
 * Display only: the row's click toggles it, so the kit control (which handles its own click) would toggle twice. */
function CompareBox({ checked, testId }: { checked: boolean; testId?: string }) {
  const c = useControls()
  return (
    <div testId={testId} aria-checked={checked} role="checkbox" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, borderRadius: RADIUS.check, flexShrink: 0,
      ...(checked ? { backgroundColor: c.check.on } : { borderWidth: 1.5, borderColor: c.check.edge }) }}>
      {checked && <Icon source={G.checkBold} size={11} color={c.check.tick} style={{ pointerEvents: 'none' }} />}
    </div>
  )
}

function isUltraCode(value: string) {
  return /^ultra[ _-]?code$/i.test(value)
}

function ultraParameter(model?: ProviderModel) {
  return model?.parameters?.find(p => (isUltraCode(p.id) || isUltraCode(p.label)) && parameterSwitch(p))
}

function ultraEnabled(model: ProviderModel | undefined, selector?: string | null) {
  const parameter = ultraParameter(model)
  return !!parameter && traitValues(model, selector)[parameter.id] === parameterSwitch(parameter)!.on
}

function manualEffort(steps: string[], previous: string | null, fallback: string | undefined, advertised: boolean) {
  if (previous && steps.includes(previous)) return previous
  if (fallback && steps.includes(fallback)) return fallback
  return advertised ? steps[0] : fallback
}

/** `ModelFooter`: the effort + fast/UltraCode/Reset controls and one row per other trait. */
const ModelFooter = memo(function ModelFooter({
  current,
  model,
  effort,
  fallbackEfforts,
  busy,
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
  tipPriority?: number
  refusals: PickerRefusals
  onPickFailed: () => void
  onModelChange: (model: string, effort: string | undefined) => Promise<boolean>
  onEffortChange: (effort: string) => Promise<boolean>
}) {
  const variant = selectedVariant(current, model)
  // The range the effort keys step through too (`effortStep.ts`): refused
  // steps leave the slider; a refused current effort stays as a dimmed
  // step that cannot be committed again (#337).
  const range = effortRange({ current, model, effort, fallbackEfforts, refusals })
  const catalogEfforts = range.catalogEfforts
  const defaultEffort = range.defaultEffort
  const effortValue = range.value
  const efforts = range.steps
  const refusedSteps = range.refused
  // No slider applies for three different reasons; the footer names which
  // one instead of a blanket unsupported note. Silence from a connection
  // that reported no tiers is unknown, never unsupported.
  const status = effortStatus({
    catalog: catalogEfforts,
    steps: efforts.filter((step) => !refusedSteps.has(step)),
    reported: current?.efforts_reported,
    refusedNone: refusedEffortsFor(refusals, [variant?.id, current?.id, model]).none,
  })
  const statusLine = !current && !model
    ? 'Choose a model to see its available options'
    : effortStatusLine(status, formatEffort)
  const ultra = ultraParameter(current)
  const ultraSwitch = ultra && parameterSwitch(ultra)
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
    const nextEffort = parameter === ultra?.id && !effort ? undefined
      : manualEffort(offeredSteps, effortValue, wantedDefault, nextEfforts.length > 0)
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
  const rows = parameters.filter((parameter) => parameter !== fast && parameter !== ultra)
  const traitsChanged = parameters.some((parameter) => (shown[parameter.id] ?? parameter.default) !== parameter.default)
  const effortChanged = effortValue != null && effortValue !== defaultEffort
  const reset = async () => {
    if (busy) return
    if (!current) {
      if (!(await onModelChange(model ?? '', undefined))) onPickFailed()
      return
    }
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
    const wantedDefault = target?.default_effort ?? current.default_effort
    const targetSteps = offerableEfforts(target?.efforts?.length ? target.efforts : catalogEfforts, refusals, [target?.id, current.id, selector], null).steps
    const nextDefault = wantedDefault && targetSteps.includes(wantedDefault) ? wantedDefault : undefined
    if (selector !== model) {
      setPending(null)
      if (!(await onModelChange(selector!, nextDefault))) return onPickFailed()
    } else if (effortChanged && nextDefault) {
      if (!(await onEffortChange(nextDefault))) return onPickFailed()
    } else if (effortChanged) {
      if (!(await onModelChange(model ?? '', undefined))) return onPickFailed()
    }
  }
  const commitEffort = async (next: string) => {
    const saved = await onEffortChange(next)
    if (!saved) onPickFailed()
    return saved
  }
  const ultraOn = !!ultra && !!ultraSwitch && traits[ultra.id] === ultraSwitch.on
  const toggleValue = ultraSwitch && (ultraOn ? ultraSwitch.off : ultraSwitch.on)
  const alternate = current && ultra && toggleValue && changeTrait(current, model, ultra.id, toggleValue)
  let toggleUltra: (() => void) | undefined
  if (current && ultra && toggleValue && alternate && !isRefusedModel(refusals, alternate.id)
    && !traitUnavailableReason(current, model, ultra.id, toggleValue)) {
    toggleUltra = () => void change(ultra.id, toggleValue)
  }
  const changed = traitsChanged || effortChanged
  const fastControl = fast && fastToggle
    ? {
        active: fastOn,
        disabled: busy || !!fastReason,
        reason: fastReason,
        onToggle: () => void change(fast.id, fastOn ? fastToggle.off : fastToggle.on),
      }
    : undefined

  return (
    <>
      <EffortSlider
        onEscape={onClose}
        efforts={efforts}
        refused={refusedSteps}
        value={effortValue ?? null}
        ultra={ultraOn}
        onToggleUltra={toggleUltra}
        disabled={busy}
        tipPriority={tipPriority}
        fast={fastControl}
        statusLine={statusLine}
        fixed={status.kind === 'fixed'}
        onReset={changed && !busy ? () => void reset() : undefined}
        onChange={commitEffort}
      />
      {rows.length > 0 && (
        <Dim dimmed={busy} style={{ paddingLeft: 4, paddingRight: 4, paddingBottom: 4, paddingTop: 2 }}>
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
    </>
  )
})

interface TierBurstState {
  gen: number
  power: number
  intensity: number
  style: EffortTierStyle
}

interface EffortFastControl {
  active: boolean
  disabled: boolean
  reason?: string | null
  onToggle: () => void
}

const GLIDE_EASE: [number, number, number, number] = [0.28, 0.04, 0.22, 1]
const EFFORT_POWER = { none: 0, low: 0, medium: 0, high: 1, xhigh: 2, ultracode: 3, ultra: 3, persistent: 3 }

// Only restart at the seam. The compositor draws every frame in between.
const SkyLayer = memo(function SkyLayer({ layer, pulse, running }: {
  layer: SkyLayerStyle
  pulse: boolean
  running: boolean
}) {
  const [cycle, setCycle] = useState(1)
  const { x, opacity } = layer
  const frame = (offset: number, alpha: number) => ({
    translateX: (x > 0 ? offset - 1 : offset) * x,
    opacity: alpha * opacity,
  })
  const rest = pulse ? 0.35 : 1
  return (
    <div key={cycle}
      paintTransform={running ? {
        generation: cycle,
        initial: frame(0, rest),
        keyframes: pulse ? [{ offset: 0.5, ...frame(0.5, 1) }] : undefined,
        animate: frame(1, rest),
        transition: { duration: layer.seconds, ease: [0, 0, 1, 1] },
      } : undefined}
      onMotionComplete={e => { if (running && e.motionGeneration === cycle) setCycle(cycle + 1) }}
      style={{ position: 'absolute', top: 0, left: 0, width: 480, height: BAR.height, opacity: running ? 1 : opacity, pointerEvents: 'none' }}>
      <svg source={layer.source} style={{ width: 480, height: BAR.height, color: layer.color }} />
    </div>
  )
})

const UNIVERSE_SIZE = BAR.height - 2
// Native sprite rotation ignores the thumb's translation. Rotate inside the same paint scope instead.
function Orbit({ source, color, seconds, running }: { source: string; color: string; seconds: number; running: boolean }) {
  const size = UNIVERSE_SIZE
  const [turn, setTurn] = useState(1)
  const style = { position: 'absolute', left: 0, top: 0, width: size, height: size, pointerEvents: 'none' } as const
  if (!PATCHED_NATIVE) return <SpinIcon source={source} size={size} color={color} periodMs={seconds * 1000} style={style} />
  return (
    <div key={turn} style={style} paintTransform={running ? {
      generation: turn,
      initial: { rotate: 0 },
      animate: { rotate: 360 },
      transition: { duration: seconds, ease: [0, 0, 1, 1] },
    } : undefined} onMotionComplete={e => { if (running && e.motionGeneration === turn) setTurn(turn + 1) }}>
      <svg source={source} style={{ width: size, height: size, color }} />
    </div>
  )
}

const Universe = memo(function Universe({ running }: { running: boolean }) {
  const offset = (THUMB - UNIVERSE_SIZE) / 2
  const layer = { position: 'absolute', left: 0, top: 0, width: UNIVERSE_SIZE, height: UNIVERSE_SIZE, pointerEvents: 'none' } as const
  return (
    <div style={{ ...layer, top: offset, left: offset }}>
      {universe.map(({ source, color, periodMs }, i) => periodMs
        ? <Orbit key={i} source={source} color={color} seconds={periodMs / 1000} running={running} />
        : <svg key={i} source={source} style={{ ...layer, color }} />)}
    </div>
  )
})

const Planet = memo(function Planet({ tier, running }: { tier: keyof typeof planets; running: boolean }) {
  const planet = planets[tier]
  const wide = tier === 'xhigh'
  const diameter = wide ? 21 : 23
  const detail = wide ? 32 : 21
  return (
    <div style={{ width: THUMB, height: THUMB, position: 'relative', pointerEvents: 'none' }}>
      <div style={{
        position: 'absolute', top: (THUMB - diameter) / 2, left: (THUMB - diameter) / 2,
        width: diameter, height: diameter, borderRadius: diameter / 2,
        borderWidth: 1, borderColor: planet.light,
        background: { type: 'linear-gradient', angle: 145, stops: [
          { color: planet.light, position: 0.12 }, { color: planet.shadow, position: 0.9 },
        ] },
      }} />
      <svg source={planet.detail} style={{
        position: 'absolute', top: (THUMB - detail) / 2, left: (THUMB - detail) / 2,
        width: detail, height: detail, color: planet.ink, opacity: wide ? 1 : 0.55,
      }} />
      <div style={{ position: 'absolute', left: -2, top: -2, width: UNIVERSE_SIZE, height: UNIVERSE_SIZE, pointerEvents: 'none' }}>
        <Orbit source={halo} seconds={trails[tier][0]!.seconds} color={planet.ink} running={running} />
      </div>
    </div>
  )
})

const rim = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TRACK} 32" fill="none"><path d="M16 1H${TRACK - 16}a15 15 0 0 1 0 30H16a15 15 0 0 1 0-30Z" stroke="#000" stroke-width="2" stroke-linecap="round"/></svg>`
const halfLap = SPAN + Math.PI * 15
const rimStroke = { kind: 'stroke', delayMs: 0, dash: halfLap / 2, ease: [...EASE.linear], from: halfLap * 4, to: 0 }

function RotatingRim({ cycleMs, color, repeat }: { cycleMs: number; color: string; repeat: boolean }) {
  const [cycle, setCycle] = useState(0)
  useEffect(() => {
    if (!repeat) return
    const timer = setTimeout(() => setCycle(c => c + 1), cycleMs)
    return () => clearTimeout(timer)
  }, [cycle, cycleMs, repeat])
  return <svg key={cycle} source={rim} {...{ paintAnimation: { ...rimStroke, cycleMs } }}
    style={{ position: 'absolute', width: TRACK, height: BAR.height, color }} />
}

function SkyFade({ color, end = false }: { color: string; end?: boolean }) {
  // GPUIX interpolates RGB even at zero alpha. Fading to transparent black leaves a dark band.
  const transparent = color.startsWith('#') ? `${color}00` : color.replace(')', ' / 0)')
  return <div style={{ position: 'absolute', ...(end ? { right: 0 } : { left: 0 }), top: 4, width: 16, height: 24,
    background: { type: 'linear-gradient', angle: end ? 270 : 90,
      stops: [{ color, position: 0 }, { color: transparent, position: 1 }] }, pointerEvents: 'none' }} />
}

const auraSky = ultraSky.map(layer => ({ ...layer, opacity: layer.opacity * ULTRA_AURA_REST }))

/** UltraCode's quiet aurora. It paints behind the effort fill, so only the unfilled track shows it. */
const UltraAura = memo(function UltraAura({ running, color }: { running: boolean; color: string }) {
  return (
    <div style={{ position: 'absolute', left: 6, right: 6, height: BAR.height, overflow: 'hidden', pointerEvents: 'none' }}>
      {auraSky.map((layer, i) => <SkyLayer key={i} layer={layer} pulse={false} running={running} />)}
      <SkyFade color={color} end />
    </div>
  )
})

const ULTRA_SURGE_SECONDS = 0.8

/** The animated rim, plus UltraCode's one-shot flare as it turns on. */
const UltraTrack = memo(function UltraTrack({ running, mode, cycleMs, surge, onSurgeEnd }: {
  running: boolean; mode: 'ultracode' | 'ultra' | 'persistent'; cycleMs: number; surge: number; onSurgeEnd: () => void
}) {
  const colors = mode === 'persistent' ? ['#72ffc7', '#dcffff'] : mode === 'ultra' ? ['#ff7caa', '#fffca8'] : ['#e18aff', '#b5f8ff']
  return (
    <div testId="ultra-track" style={{ position: 'absolute', left: 0, top: 0, width: TRACK, ...BAR, pointerEvents: 'none' }}>
      {mode === 'ultracode' && surge > 0 && running && (
        <div style={{ position: 'absolute', left: 6, right: 6, height: BAR.height, overflow: 'hidden', pointerEvents: 'none' }}>
          <div key={surge} testId="ultra-surge"
            paintTransform={{
              generation: surge,
              retain: true,
              initial: { translateX: -96, opacity: 0 },
              keyframes: [{ offset: 0.3, translateX: -60, opacity: 0.9 }],
              animate: { translateX: 0, opacity: 0 },
              transition: { duration: ULTRA_SURGE_SECONDS, ease: GLIDE_EASE },
            }}
            onMotionComplete={e => { if (e.motionGeneration === surge) onSurgeEnd() }}
            style={{ position: 'absolute', top: 0, left: 0, width: 480, height: BAR.height, pointerEvents: 'none' }}>
            <svg source={ultraSurge.source} style={{ width: 480, height: BAR.height, color: ultraSurge.color }} />
          </div>
        </div>
      )}
      <svg source={rim} style={{ position: 'absolute', width: TRACK, height: BAR.height, color: colors[0] }} />
      {running && <RotatingRim cycleMs={cycleMs} color={colors[1]!} repeat={mode === 'ultracode'} />}
    </div>
  )
})

export function EffortSlider({
  efforts,
  refused,
  value,
  ultra = false,
  onToggleUltra,
  disabled,
  fast,
  statusLine,
  fixed = false,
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
  ultra?: boolean
  onToggleUltra?: () => void
  disabled: boolean
  fast?: EffortFastControl
  /** One compact line naming why no slider applies; null while it does. */
  statusLine?: string | null
  /** The single offered tier is fixed; its indicator dots the status line. */
  fixed?: boolean
  tipPriority?: number
  onReset?: () => void
  onChange: (effort: string) => Promise<boolean>
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const track = useRef<PublicInstance | null>(null)
  const [drag, setDrag] = useState<number | null>(null)
  // The track stays fixed through a gesture. Read native bounds once, even for a same-tick click.
  const dragRef = useRef<{ left: number; span: number; at: number } | null>(null)
  const [pending, setPending] = useState<{ effort: string; from: string | null } | null>(null)
  const [burst, setBurst] = useState<TierBurstState | null>(null)
  // UltraCode flares only when it turns on here, not when the picker opens with it already on.
  const [surge, setSurge] = useState({ seen: ultra, gen: 0, done: 0 })
  if (surge.seen !== ultra) setSurge({ ...surge, seen: ultra, gen: ultra && !REDUCED_MOTION ? surge.gen + 1 : surge.gen })
  const endSurge = useCallback(() => setSurge(s => ({ ...s, done: s.gen })), [])
  const burstSeq = useRef(0)

  // Once acknowledged, an optimistic step must not reappear on Reset.
  if (pending && pending.from !== value) setPending(null)
  const shown = pending && pending.from === value ? pending.effort : value
  const max = Math.max(1, efforts.length - 1)
  const index = Math.max(0, efforts.indexOf(shown ?? ''))
  const at = drag ?? index / max
  const live = drag === null ? index : Math.round(drag * max)
  const label = efforts[live] ?? efforts[0] ?? 'medium'
  const dark = t.variant === 'dark'

  const visual = effortTierStyle(label, live, efforts.length, dark)
  const ultraStyle = effortTierStyle('ultracode', 0, 1, dark)
  const mode = ultra ? 'ultracode' : visual.tier === 'ultra' || visual.tier === 'persistent' ? visual.tier : null
  const adjustable = efforts.length > 1
  const locked = disabled || !adjustable
  const reason = adjustable ? undefined : statusLine ?? 'No other effort levels available'
  const pulse = useLoopRunning((adjustable || ultra) && PATCHED_NATIVE && !REDUCED_MOTION)
  const sky = trails[visual.tier]
  const fastColors = fastModeStyle(dark)
  // The status line carries the tier name when fixed, so the caption stays
  // the plain section name rather than repeating it.
  const showStatus = !adjustable && !ultra && !!statusLine
  const caption = showStatus ? 'Effort' : efforts.length ? formatEffort(label) : 'Effort'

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
    const style = effortTierStyle(efforts[index] ?? label, index, efforts.length, dark)
    const power = EFFORT_POWER[style.tier]
    if (index > prev && power && !REDUCED_MOTION) {
      setBurst({
        gen: ++burstSeq.current,
        power,
        intensity: tierUpIntensity(index, max, index - prev),
        style,
      })
    } else {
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

  const pointerAt = (x?: number) => {
    const grip = dragRef.current!
    return x === undefined ? grip.at : Math.min(1, Math.max(0, (x - grip.left) / grip.span))
  }
  const commit = async (next: number) => {
    if (disabled || !efforts.length) return
    const clamped = Math.min(max, Math.max(0, next))
    const effort = efforts[clamped]!
    if (effort === shown || refused?.has(effort)) return
    setPending({ effort, from: value })
    if (!(await onChange(effort))) setPending(null)
  }

  const ease = [...EASE.out] as [number, number, number, number]
  const glide = { duration: REDUCED_MOTION || drag !== null ? 0 : 0.2, ease: GLIDE_EASE }
  const offset = SPAN * at
  const particles = useMemo(() => (burst ? burstParticles(burst.intensity) : []), [burst])
  const burstCenter = THUMB / 2
  const fastReason = fast ? fast.reason : 'not offered for this model'
  const fastTip = fastReason ? `Fast mode: ${fastReason}` : fast?.active ? 'Turn off Fast mode' : 'Turn on Fast mode'
  const boostTip = !onToggleUltra ? 'UltraCode is unavailable for this model configuration'
    : ultra ? 'Turn off UltraCode' : 'Turn on UltraCode'

  return (
    <Dim dimmed={disabled} style={{ flexDirection: 'column', gap: 4, paddingLeft: 12, paddingRight: 12, paddingTop: 5, paddingBottom: 9 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <Tip label={reason ?? effortDescription(label)} side="top" size={144} priority={tipPriority}>
          <div testId="effort-tier-badge" style={{ display: 'flex', alignItems: 'center', height: 24, width: 144 }}>
            <Label color={!showStatus && efforts.length ? visual.accent : t.textSecondary} weight={600} size={12} lineHeight={16} truncate>
              {caption}
            </Label>
            {ultra && <Label color={ultraStyle.accent} size={12} weight={600}> · UltraCode</Label>}
          </div>
        </Tip>
        <div style={{ flexGrow: 1 }} />
        <Tip label={fastTip} side="top" size={24} priority={tipPriority}>
          <IconButton testId="fast-toggle" label={fastTip} size="sm" icon={G.boltOutline} motion="bolt"
            disabled={disabled || !fast || fast.disabled} active={fast?.active} onClick={fast?.onToggle}
            style={fast?.active ? { backgroundColor: fastColors.bg } : undefined}>
            {fast?.active ? <Icon source={G.bolt} size={14} color={fastColors.accent} style={{ pointerEvents: 'none' }} /> : null}
          </IconButton>
        </Tip>
        <Tip label={boostTip} side="top" size={24} priority={tipPriority}>
          <IconButton testId="effort-ultracode" label={boostTip} size="sm" icon={G.spark} motion="spark" disabled={disabled || !onToggleUltra} active={ultra}
            onClick={onToggleUltra} style={ultra ? { backgroundColor: ultraStyle.pillBg } : undefined}>
            {ultra ? <Icon source={G.spark} size={14} color={ultraStyle.accent} style={{ pointerEvents: 'none' }} /> : null}
          </IconButton>
        </Tip>
        <div style={{ width: 1, height: 14, backgroundColor: t.border }} />
        <Tip label="Reset effort and model options" side="top" size={24} priority={tipPriority}>
          <IconButton testId="effort-reset" label="Reset to defaults" size="sm" icon={G.reset} motion="resetDefaults" disabled={disabled || !onReset} onClick={onReset} />
        </Tip>
      </div>

      {showStatus ? (
        // One quiet line in the track's place: a dead slider would promise
        // a choice that is not there. Height matches the track so switching
        // models does not resize the panel.
        <div testId="effort-status" style={{ display: 'flex', alignItems: 'center', gap: 6, height: BAR.height, paddingLeft: 4 }}>
          {fixed && <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: visual.accent, flexShrink: 0 }} />}
          <Label color={t.textSecondary} size={12} lineHeight={16} truncate>{statusLine}</Label>
        </div>
      ) : (
      <div
        ref={(el) => {
          track.current = el
        }}
        testId="effort-slider"
        role="slider"
        aria-label="Effort"
        aria-valuemin={0}
        aria-valuemax={adjustable ? max : 0}
        aria-valuenow={live}
        aria-valuetext={ultra ? `${caption}, UltraCode on` : caption}
        aria-disabled={locked || undefined}
        tabIndex={locked ? -1 : 0}
        onMouseDown={(e) => {
          if (locked || !track.current) return
          const bounds = renderer?.getElementBounds?.(track.current.id)
          if (!bounds || bounds.width <= BAR.height) return
          dragRef.current = { left: bounds.x + BAR.borderRadius, span: bounds.width - BAR.height, at }
          dragRef.current.at = pointerAt(e.x)
        }}
        onMouseMove={(e) => {
          if (dragRef.current === null || e.pressedButton !== 0) return
          const next = pointerAt(e.x)
          if (next === dragRef.current.at) return
          dragRef.current.at = next
          setDrag(next)
        }}
        onMouseUp={(e) => {
          if (dragRef.current === null) return
          const next = Math.round(pointerAt(e.x) * max)
          dragRef.current = null
          setDrag(null)
          void commit(next)
        }}
        onMouseLeave={() => {
          if (dragRef.current === null) return
          const next = Math.round(dragRef.current.at * max)
          dragRef.current = null
          setDrag(null)
          void commit(next)
        }}
        onKeyDown={(e) => {
          if (e.key === 'escape') {
            e.preventDefault()
            onEscape()
            return
          }
          if (locked) return
          const step = e.key === 'right' || e.key === 'up' ? 1 : e.key === 'left' || e.key === 'down' ? -1 : 0
          if (step || e.key === 'home' || e.key === 'end') {
            void commit(e.key === 'home' ? 0 : e.key === 'end' ? max : index + step)
          }
        }}
        style={{ position: 'relative', ...BAR, width: TRACK, flexShrink: 0, cursor: locked ? 'default' : drag !== null ? 'grabbing' : 'grab',
          focusVisible: { outlineWidth: 2, outlineOffset: 2, outlineColor: t.text } }}
      >
        <div ref={pulse.ref} style={{ position: 'absolute', left: 0, right: 0, ...BAR, backgroundColor: ultra ? ultraStyle.fillStart : ink(t, 0.1), pointerEvents: 'none' }} />
        {ultra && <UltraAura color={ultraStyle.fillStart} running={pulse.running} />}
        {!adjustable && !ultra ? (
          <div style={{ position: 'absolute', left: INSET, top: INSET, width: THUMB, height: THUMB, borderRadius: THUMB / 2, backgroundColor: ink(t, 0.2), pointerEvents: 'none' }} />
        ) : (
          <>
          <motion.div initial={false} animate={{ width: offset + BAR.height }} transition={glide} style={{
              position: 'absolute', top: 0, left: 0, ...BAR,
              background: {
                type: 'linear-gradient',
                angle: 90,
                stops: [
                  { color: visual.fillStart, position: 0.12 },
                  { color: visual.fillEnd, position: 1 },
                ],
              },
              overflow: 'hidden',
              pointerEvents: 'none',
            }}>
              <div style={{ position: 'absolute', left: 6, right: BAR.borderRadius, height: BAR.height, overflow: 'hidden', pointerEvents: 'none' }}>
                {sky.map((layer, i) => (
                  <SkyLayer key={`${visual.tier}:${i}`} layer={layer} pulse={visual.tier === 'xhigh' && i === 0} running={pulse.running} />
                ))}
                <SkyFade color={visual.fillStart} />
              </div>
            {/* Energy surge wave sweeping across the fill capsule on tier-up */}
            {burst && PATCHED_NATIVE && Array.from({ length: burst.power }, (_, wave) => (
              <div key={`${burst.gen}:${wave}`}
                paintTransform={{
                  generation: burst.gen,
                  retain: true,
                  initial: { translateX: -96, opacity: 0 },
                  keyframes: [{ offset: 0.65, translateX: TRACK * 0.75, opacity: 0.45 + burst.power * 0.14 }],
                  animate: { translateX: TRACK + 24, opacity: 0 },
                  transition: { duration: 0.52, delay: wave * 0.14, ease: GLIDE_EASE },
                }}
                style={{ position: 'absolute', top: 6, left: 0, width: 96, height: BAR.height - 12, display: 'flex', pointerEvents: 'none' }}
              >
                <div style={{ width: 48, height: '100%', background: { type: 'linear-gradient', angle: 90, stops: [{ color: 'rgba(255,255,255,0)', position: 0 }, { color: burst.style.sparkPrimary, position: 1 }] } }} />
                <div style={{ width: 48, height: '100%', background: { type: 'linear-gradient', angle: 90, stops: [{ color: burst.style.sparkPrimary, position: 0 }, { color: 'rgba(255,255,255,0)', position: 1 }] } }} />
              </div>
            ))}
          </motion.div>
          {mode && <UltraTrack mode={mode} cycleMs={ultra ? Math.round(7200 - 2600 * live / max) : 4200}
            surge={surge.gen > surge.done ? surge.gen : 0} onSurgeEnd={endSurge} running={pulse.running} />}

        {/* Notch step dots */}
        {efforts.map((item, i) => (
          <div
            key={item}
            style={{
              position: 'absolute',
              left: BAR.borderRadius + (SPAN * i) / max - 2,
              top: BAR.borderRadius - 2,
              width: 4,
              height: 4,
              borderRadius: 2,
              backgroundColor: ultra || i / max <= at + 0.001 ? 'rgba(255, 255, 255, 0.85)' : ink(t, 0.42),
              opacity: refused?.has(item) ? 0.35 : 1,
              pointerEvents: 'none',
            }}
          />
        ))}

        <div paintTransform={PATCHED_NATIVE ? { initial: false, animate: { translateX: offset }, transition: glide } : undefined}
          style={{ position: 'absolute', top: INSET, left: INSET + (PATCHED_NATIVE ? 0 : offset), width: THUMB, height: THUMB, pointerEvents: 'none' }}>
        {burst && (
          <div key={burst.gen} testId="effort-tier-burst" style={{ position: 'absolute', left: 0, top: 0, width: THUMB, height: THUMB, pointerEvents: 'none' }}>
            {/* Transform blur would filter the whole square behind the ring. */}
            <div
              paintTransform={
                PATCHED_NATIVE
                  ? {
                      generation: burst.gen,
                      retain: true,
                      origin: [0.5, 0.5],
                      initial: { scale: 0.85, opacity: 0 },
                      keyframes: [{ offset: 0.35, scale: 1.08, opacity: 0.9 }],
                      animate: { scale: 1.12, opacity: 0 },
                      transition: { duration: 0.68 + burst.power * 0.08, ease },
                    }
                  : undefined
              }
              onMotionComplete={(e) => {
                if (e.motionGeneration === burst.gen) setBurst((cur) => (cur?.gen === burst.gen ? null : cur))
              }}
              style={{
                position: 'absolute',
                left: burstCenter - 14,
                top: burstCenter - 14,
                width: 28,
                height: 28,
                borderRadius: 14,
                borderWidth: 1.5,
                borderColor: '#ffffff',
                pointerEvents: 'none',
              }}
            />
            {/* Direct the sparks back along the filled track. */}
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
                          { offset: 0.24, translateX: -14 - Math.abs(p.dx) * 0.45, translateY: p.dy * 0.25, rotate: p.angleDeg, scale: p.peakScale, opacity: 1 },
                        ],
                        animate: { translateX: -22 - Math.abs(p.dx), translateY: p.dy * 0.35, rotate: p.angleDeg + 10, scale: 0.15, opacity: 0 },
                        transition: { duration: 0.42 + burst.power * 0.08, delay: 0.18 + p.delay, ease },
                      }
                    : undefined
                }
                style={{
                  position: 'absolute',
                  left: burstCenter - p.width / 2,
                  top: burstCenter - p.height / 2,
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

          {visual.tier === 'ultracode' || visual.tier === 'ultra' || visual.tier === 'persistent'
            ? <Universe running={pulse.running} /> : <Planet tier={visual.tier} running={pulse.running} />}
        </div>
        </>
        )}
      </div>
      )}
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
  const tierStyle = effort ? effortTierStyle(effort, 2, 5, dark) : null
  const ultra = traits.some(isUltraCode)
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
        <Label color={tierStyle.accent} size={12} weight={tierStyle.tier === 'ultracode' || tierStyle.tier === 'xhigh' ? 600 : 500} lineHeight={16} style={{ flexShrink: 0 }}>
          {effort}
        </Label>
      )}
      {traits.length > 0 && fit.effort && (
        <Label color={ultra ? effortTierStyle('ultracode', 0, 1, dark).accent : t.textSecondary} lineHeight={16} style={{ flexShrink: 0 }}>
          {traits.join(' · ')}
        </Label>
      )}
    </div>
  )
}

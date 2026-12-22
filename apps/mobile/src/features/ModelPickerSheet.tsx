// The compact model picker (Agent & model): one bottom sheet with the
// provider + account chip, favorite-first model rows, a reasoning segmented
// control, Fast / UltraCode / permission chips on one row, and Cancel /
// Reset / Apply. The same body renders in the composer's sheet and in the
// `/composer-options` route (ThreadPanels' "Switch model").
import Animated, { FadeInRight, FadeInLeft, useReducedMotion } from "react-native-reanimated";
import { ActivitySurface } from "../ui/ActivitySurface";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  backendLabel,
  catalogBackends,
  changeTrait,
  favoriteForModel,
  findModel,
  indexModelChoices,
  modelChoices,
  parameterSwitch,
  selectedVariant,
  traitUnavailableReason,
  traitValues,
  type ModelChoice,
} from "../../../../packages/koko-client/src/models.ts";
import { autoCompactMark } from "../../../../packages/koko-client/src/compaction.ts";
import { coordinatorEditsEnforced } from "../../../../packages/koko-client/src/coordinator.ts";
import { effortStatus, effortStatusLine } from "../../../../packages/koko-client/src/effortStatus.ts";
import { limitLabel } from "../../../../packages/koko-client/src/limitLabel.ts";
import { limitPace } from "../../../../packages/koko-client/src/limitPace.ts";
import {
  NO_REFUSALS,
  isRefusedModel,
  modelOffered,
  offerableEfforts,
  refusedEffortsFor,
} from "../../../../packages/koko-client/src/pickerRefusals.ts";
import { onlyFullAccess, permissionLockNote, permissionModeFor } from "../../../../packages/koko-client/src/permissionModes.ts";
import { accountLabel } from "../state/accountLabel";
import { loadAccounts, useAccounts } from "../state/accounts";
import { rememberArmedSwitch } from "../state/armedSwitch";
import { setDraft, useDraft } from "../state/draft";
import { useFavoriteModels } from "../state/favoriteModels";
import { favoriteEntries, type FavoriteEntry } from "../state/favoriteModelsModel";
import { useLayout } from "../state/layout";
import { settingsRpc } from "../state/machineChoice";
import { useComposerProviders } from "../state/machineProviders";
import type {
  CoordinatorSwitchHarnessParams,
  PermissionMode,
  PickerRefusals,
  ProviderKind,
  ProviderStatus,
  Thread,
} from "../state/protocol";
import { isFreeChatProject, providerDisplayName } from "../state/protocol";
import { errorText, loadThread, refresh, rpc, useThreadValue } from "../state/runtime";
import { useSettings } from "../state/settings";
import type { ThreadState } from "../state/transcript";
import { Busy } from "../ui/Busy";
import type { IconName } from "../ui/icons";
import { ErrorBanner, Icon, IconButton, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { SearchField } from "../ui/Search";
import { showToast } from "../ui/Toast";
import { radius, space, useTheme } from "../ui/theme";
import {
  combinedProviderRows,
  effortWord,
  fastModeParameter,
  favoriteStarState,
  nextTraitSelector,
  orderModelChoices,
  permissionAfterSwitch,
  permissionShortLabel,
  pickerFavoriteKey,
  pickerPermissionOptions,
  providerAccountChip,
  recallFavoriteSelection,
  resetModelReasoning,
  resetPermissionChoice,
  switchTargetDraft,
  traitEnabled,
  ultraCodeParameter,
  type ProviderAccountRow,
} from "./modelPickerModel";
import { usePickerFavoriteTraits } from "./pickerFavoriteTraits";

export interface ReplyPicker {
  providers: ProviderStatus[];
  initial?: { kind: ProviderKind; instance: string; model: string };
  onApply: (kind: ProviderKind, instance: string, model: string) => void;
}

export type PickerPanel = "main" | "providers" | "permissions" | "usage";

const selectUsage = (state: ThreadState) => state.providerUsage;
const selectContextMeter = (state: ThreadState) => state.contextMeter;

const PERMISSION_ICON: Record<PermissionMode, IconName> = {
  supervised: "lock.shield",
  "accept-edits": "square.and.pencil",
  auto: "shield",
  "full-access": "lock.open",
};

/** The composer's model & permission picker as a compact bottom sheet. */
export function ModelPickerSheet({
  visible,
  thread,
  replyPicker,
  initialPanel = "main",
  onClose,
}: {
  visible: boolean;
  thread?: Thread | null;
  replyPicker?: ReplyPicker;
  initialPanel?: PickerPanel;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const { wide } = useLayout();
  const keyboard = useKeyboardState(state => state.height);
  const [modalHeight, setModalHeight] = useState(height);
  // Android may resize the modal independently. Reserve only the part
  // still covered, and release it immediately when the IME closes.
  const overlap = Math.max(0, keyboard - Math.max(0, height - modalHeight));
  const maxHeight = Math.max(0, modalHeight - overlap - insets.top - 24);
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      hardwareAccelerated
      onRequestClose={onClose}
    >
      <SafeAreaProvider>
        <View
          onLayout={event => setModalHeight(event.nativeEvent.layout.height)}
          style={{ flex: 1, paddingBottom: overlap, justifyContent: "flex-end", paddingTop: insets.top + 8 }}
        >
          <Pressable
            accessible
            accessibilityRole="button"
            accessibilityLabel="Close model picker"
            onPress={onClose}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
          />
          {/* The native modal owns the fade. An entering animation on the
              safe-area view can leave the whole panel invisible on Android. */}
          <SafeAreaView
            edges={["bottom"]}
            mode="margin"
            accessibilityViewIsModal
            onAccessibilityEscape={onClose}
            style={{
              width: "96%",
              marginBottom: 10,
              maxWidth: wide ? 560 : undefined,
              alignSelf: "center",
              maxHeight,
              flexShrink: 1,
              borderRadius: radius.xl,
              overflow: "hidden",
            }}
          >
            <View pointerEvents="none" style={StyleSheet.absoluteFill}>
              <ActivitySurface variant="glass" sampleBackdrop style={[StyleSheet.absoluteFill, { borderRadius: radius.xl }]} />
            </View>
            <ModelPickerPanel
              thread={thread}
              replyPicker={replyPicker}
              initialPanel={initialPanel}
              onClose={onClose}
              showGrabber
              bottomInset={14}
            />
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

/**
 * The picker's body. `fill` lets it fill a native sheet (`/composer-options`);
 * the modal lets it size to its content up to the sheet's max height.
 */
export function ModelPickerPanel({
  thread,
  replyPicker,
  initialPanel = "main",
  onClose,
  fill = false,
  showGrabber = false,
  bottomInset = 0,
}: {
  thread?: Thread | null;
  replyPicker?: ReplyPicker;
  initialPanel?: PickerPanel;
  onClose: () => void;
  fill?: boolean;
  showGrabber?: boolean;
  bottomInset?: number;
}) {
  const draft = useDraft();
  const { colors, dark } = useTheme();
  const insetFill = colors.raised;
  const composerProviders = useComposerProviders(thread);
  const providers = replyPicker?.providers ?? composerProviders;
  const { settings } = useSettings();
  const { accounts: accountSummaries } = useAccounts();
  const { favorites, toggleFavorite, removeFavorite } = useFavoriteModels();
  const { traits: favoriteTraits, setTrait: setFavoriteTrait } = usePickerFavoriteTraits();
  const usage = useThreadValue(thread?.id ?? "", selectUsage);
  const meter = useThreadValue(thread?.id ?? "", selectContextMeter);

  const baseKind = replyPicker?.initial?.kind ?? replyPicker?.providers[0]?.kind ?? thread?.provider.kind ?? draft.provider;
  const baseInstance = replyPicker ? replyPicker.initial?.instance ?? "default" : thread?.provider.instance ?? draft.instance ?? "default";
  const baseProvider = providers.find((item) => item.kind === baseKind);
  const baseLocked = onlyFullAccess(baseProvider ?? baseKind);
  const basePermission: PermissionMode = baseLocked
    ? "full-access"
    : permissionModeFor(baseProvider ?? baseKind, thread?.permission_mode ?? draft.permission);
  const baseModel = replyPicker ? replyPicker.initial?.model ?? "" : (thread ? thread.model : draft.model) ?? "";
  const baseEffort = replyPicker ? "" : (thread ? thread.effort : draft.effort) ?? "";

  const [kind, setKind] = useState<ProviderKind>(baseKind);
  const [instance, setInstance] = useState<string>(baseInstance);
  const [model, setModel] = useState<string>(baseModel);
  const [effort, setEffort] = useState<string>(baseEffort);
  const [permission, setPermission] = useState<PermissionMode>(basePermission);
  const [panel, setPanel] = useState<PickerPanel>(initialPanel);
  const firstPanel = useRef(true);
  useEffect(() => { firstPanel.current = false; }, []);
  const [usageFromMain, setUsageFromMain] = useState(false);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refusals, setRefusals] = useState<PickerRefusals>(NO_REFUSALS);

  const listed = providers.find((item) => item.kind === kind);
  const [catalog, setCatalog] = useState<{ instance: string; status: ProviderStatus }>();
  const forReplies = !!replyPicker;
  useEffect(() => {
    if (!forReplies) return;
    let cancelled = false;
    setCatalog(undefined);
    setError("");
    void settingsRpc("providers.accounts.catalog", { provider: { kind, instance } }).then(status => {
      if (cancelled) return;
      if (!status.available || !status.models?.length) {
        setError("No available models. Choose another account.");
        return;
      }
      setCatalog({ instance, status });
    }).catch(() => {
      if (!cancelled) setError("Could not load models for this account.");
    });
    return () => { cancelled = true; };
  }, [forReplies, kind, instance]);
  const provider = forReplies && catalog?.instance === instance && catalog.status.kind === kind
    ? catalog.status : listed;
  const locked = onlyFullAccess(provider ?? kind);
  const effectivePermission = locked
    ? "full-access"
    : permissionModeFor(provider ?? kind, permission);
  const permissionOptions = pickerPermissionOptions({
    kind,
    sessionId: thread?.provider_session_id,
    supportedModes: provider?.supported_permission_modes,
    refusals,
    current: effectivePermission,
  });
  const offeredPermission =
    permissionOptions.find((option) => option.value === effectivePermission)?.value ??
    permissionOptions.find((option) => !option.refused)?.value ??
    permissionOptions[0]?.value ??
    effectivePermission;
  const permissionShort =
    permissionOptions.find((option) => option.value === offeredPermission)?.short ??
    permissionShortLabel(offeredPermission);

  const projectId = thread?.project_id ?? (isFreeChatProject(draft.projectId) ? undefined : draft.projectId || undefined);
  const refreshRefusals = useCallback(() => {
    if (replyPicker) return;
    void rpc("picker.refusals", {
      provider: { kind, instance },
      ...(projectId ? { project_id: projectId } : {}),
      ...(thread?.provider_session_id ? { session_id: thread.provider_session_id } : {}),
    })
      .then(setRefusals)
      .catch(() => setRefusals(NO_REFUSALS));
  }, [replyPicker, kind, instance, projectId, thread?.provider_session_id]);
  useEffect(refreshRefusals, [refreshRefusals]);
  useEffect(() => {
    void loadAccounts();
  }, []);

  const idle = !thread || thread.status === "idle" || thread.status === "failed";
  const canSwitchAgent = !thread?.subagent && idle;
  const ran = !!thread?.provider_session_id;
  const coordinator = !!thread?.coordinator_project_id;
  const coordinatorProjectId = thread?.coordinator_project_id;

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await work();
      return true;
    } catch (cause) {
      setError(errorText(cause, "change that setting"));
      refreshRefusals();
      return false;
    } finally {
      setBusy(false);
    }
  }

  const defaultModel = provider?.models?.find(item => item.is_default);
  const selectedModel = model ? findModel(provider?.models ?? [], model) : defaultModel;
  const selectedModelId = selectedModel?.id ?? model ?? "";
  const byId = useMemo(() => indexModelChoices(provider?.models ?? []), [provider?.models]);
  const catalogRow = useCallback((choice: ModelChoice) => byId.get(choice.id), [byId]);
  const { models: allChoices, customId: customChoice } = useMemo(
    () => modelChoices(provider?.models ?? [], model, query),
    [provider?.models, model, query],
  );
  const customId = replyPicker ? undefined : customChoice;
  const visibleModels = useMemo(
    () =>
      allChoices.filter(
        (choice) => !!choice.id && modelOffered(refusals, choice.id, selectedModel?.id ?? model),
      ),
    [allChoices, refusals, selectedModel?.id, model],
  );
  const ordered = useMemo(
    () => orderModelChoices(visibleModels, favorites, kind, instance, catalogRow),
    [visibleModels, favorites, kind, instance, catalogRow],
  );
  const favoriteChoices = ordered.favorites;
  const otherChoices = ordered.rest;
  const searching = query.trim().length > 0;
  const crossFavorites = useMemo(
    () =>
      favoriteEntries(favorites, providers).filter(
        (entry) =>
          entry.favorite.kind !== kind || (entry.favorite.instance ?? "default") !== instance,
      ),
    [favorites, providers, kind, instance],
  );
  const shownCrossFavorites = searching ? [] : crossFavorites;
  const multiBackend = catalogBackends(provider?.models ?? []).length > 1;

  const selectedVariantRow = selectedVariant(selectedModel, model);
  const catalogEfforts =
    (selectedVariantRow?.efforts?.length ? selectedVariantRow.efforts : selectedModel?.efforts) ??
    provider?.supported_efforts ??
    [];
  const effortIds = [selectedVariantRow?.id, selectedModel?.id, model];
  const { steps: effortSteps, refused: refusedEfforts } = offerableEfforts(
    catalogEfforts,
    refusals,
    effortIds,
    effort,
  );
  const efforts = ["", ...effortSteps];
  const status = effortStatus({
    catalog: catalogEfforts,
    steps: effortSteps.filter((step) => !refusedEfforts.has(step)),
    reported: selectedModel?.efforts_reported,
    refusedNone: refusedEffortsFor(refusals, effortIds).none,
  });

  const fastParam = fastModeParameter(selectedModel);
  const ultraParam = ultraCodeParameter(selectedModel);
  const selectedTraits = selectedModel ? traitValues(selectedModel, model) : {};
  const fastOn = traitEnabled(selectedModel, model, fastParam);
  const ultraOn = traitEnabled(selectedModel, model, ultraParam);
  const fastToggle = fastParam ? parameterSwitch(fastParam) : null;
  const ultraToggle = ultraParam ? parameterSwitch(ultraParam) : null;
  const fastLocked = !fastParam || !selectedModel?.variants?.length;
  const ultraLocked = !ultraParam || !selectedModel?.variants?.length;
  const fastNext = selectedModel ? nextTraitSelector(selectedModel, model, fastParam, !fastOn) : undefined;
  const ultraNext = selectedModel ? nextTraitSelector(selectedModel, model, ultraParam, !ultraOn) : undefined;
  const fastReason =
    selectedModel && fastParam && fastToggle && !fastLocked
      ? traitUnavailableReason(
          selectedModel,
          model,
          fastParam.id,
          !fastOn ? fastToggle.on : fastToggle.off,
        )
      : null;
  const ultraReason =
    selectedModel && ultraParam && ultraToggle && !ultraLocked
      ? traitUnavailableReason(
          selectedModel,
          model,
          ultraParam.id,
          !ultraOn ? ultraToggle.on : ultraToggle.off,
        )
      : null;
  const extraTraits =
    selectedModel?.parameters?.filter(
      (parameter) => parameter.id !== fastParam?.id && parameter.id !== ultraParam?.id,
    ) ?? [];

  const providerRows = combinedProviderRows({
    providers,
    accounts: accountSummaries,
    currentKind: kind,
    currentInstance: instance,
    ran,
    canSwitch: canSwitchAgent,
  });
  const matches = searching ? providers.flatMap(agent => {
    if (agent.kind === kind) return [];
    const account = providerRows.find(row => row.kind === agent.kind && !row.disabled)
      ?? providerRows.find(row => row.kind === agent.kind);
    if (!account) return [];
    return modelChoices(agent.models ?? [], "", query).models
      .filter(choice => choice.id)
      .map(choice => ({ account, choice }));
  }) : [];
  const accountChip = providerAccountChip(provider, accountSummaries, instance, ran);
  const providerName = provider?.display_name ?? providerDisplayName(kind as ProviderKind);

  const context = usage?.context;
  const fraction =
    context && context.window_tokens > 0
      ? Math.min(1, context.used_tokens / context.window_tokens)
      : 0;
  const bodyStyle = fill ? { flex: 1 } : { flexShrink: 1 };
  const scrollStyle = fill ? { flex: 1 } : { flexShrink: 1 };
  const autoMark = autoCompactMark(
    settings?.compaction?.auto_compact_tokens?.[baseKind],
    context?.window_tokens,
  );

  function chooseCustom(id: string) {
    setModel(id);
    closeSearch();
  }

  function closeSearch() {
    setQuery("");
    setSearchOpen(false);
    Keyboard.dismiss();
  }

  function chooseModel(choice: ModelChoice) {
    if (busy) return;
    if (searchOpen) closeSearch();
    const row = catalogRow(choice);
    if (choice.custom) {
      chooseCustom(choice.id);
      return;
    }
    if (!row) {
      setModel(choice.id);
      if (!thread || provider?.supports_effort_switch) setEffort(choice.default_effort ?? "");
      return;
    }
    const favorite = favoriteForModel(favorites, kind, row, instance);
    const key = pickerFavoriteKey(kind, instance, row.id);
    const recalled = recallFavoriteSelection({
      model: row,
      id: choice.id,
      favorite,
      ultraValue: favoriteTraits[key],
      refusals,
    });
    setModel(recalled.model);
    if (!thread || provider?.supports_effort_switch) setEffort(recalled.effort);
  }

  function toggleStar(choice: ModelChoice) {
    const row = catalogRow(choice);
    if (!row || busy) return;
    const favorite = favoriteForModel(favorites, kind, row, instance);
    const starred = !!favorite;
    const checked = selectedModelId === choice.id;
    const currentEffort = effort || selectedModel?.default_effort || null;
    const currentSpeed = selectedModel && fastParam ? selectedTraits[fastParam.id] : undefined;
    const offered = [
      ...(row.efforts ?? []),
      ...(row.variants ?? []).flatMap((variant) => variant.efforts ?? []),
    ];
    const starState = favoriteStarState({
      favorite,
      checked,
      currentEffort,
      currentSpeed,
      rowOffered: offered,
    });
    const key = pickerFavoriteKey(kind, instance, row.id);
    const ultraValue = checked && ultraParam ? selectedTraits[ultraParam.id] : undefined;
    const storedUltra = favoriteTraits[key];
    const ultraUpdates = starred && checked && (storedUltra ?? null) !== (ultraValue ?? null);
    if (starred && checked && starState.updates) {
      toggleFavorite(row, kind, instance, starState.config);
      setFavoriteTrait(key, ultraValue);
    } else if (starred && checked && ultraUpdates) {
      // Shared favorites update in place only for effort/speed; keep the star
      // and update the picker's UltraCode sidecar.
      if (favorite) removeFavorite(favorite);
      toggleFavorite(row, kind, instance, starState.config);
      setFavoriteTrait(key, ultraValue);
    } else if (starred) {
      toggleFavorite(row, kind, instance, starState.config);
      setFavoriteTrait(key, undefined);
    } else {
      toggleFavorite(row, kind, instance, starState.config);
      setFavoriteTrait(key, checked ? ultraValue : undefined);
    }
  }

  function chooseCrossFavorite(entry: FavoriteEntry) {
    if (!entry.available || !entry.agent || !entry.row || busy || !canSwitchAgent) return;
    const target = providers.find((item) => item.kind === entry.favorite.kind);
    if (!target) return;
    const inst = entry.favorite.instance ?? "default";
    const fullRow =
      findModel(target.models ?? [], entry.row.id) ??
      findModel(target.models ?? [], entry.favorite.id);
    const fitted = fullRow ?? { ...entry.row };
    const key = pickerFavoriteKey(target.kind, inst, fullRow?.id ?? entry.row.id);
    const recalled = recallFavoriteSelection({
      model: fitted,
      id: fullRow?.id ?? entry.row.id,
      favorite: entry.favorite,
      ultraValue: favoriteTraits[key],
      refusals,
    });
    setKind(target.kind);
    setInstance(inst);
    setModel(recalled.model);
    setEffort(recalled.effort);
    setPermission(
      target.kind !== kind ? permissionAfterSwitch(target, effectivePermission) : effectivePermission,
    );
    setPanel("main");
    setQuery("");
    setSearchOpen(false);
  }

  function chooseProviderRow(row: ProviderAccountRow) {
    if (row.disabled || busy) return;
    const next = providers.find((item) => item.kind === row.kind);
    if (!next) return;
    const switched = switchTargetDraft(
      { kind, instance, model, effort, permission: effectivePermission },
      next,
      row.instance,
    );
    setKind(switched.kind);
    setInstance(switched.instance);
    setModel(switched.model);
    setEffort(switched.effort);
    setPermission(switched.permission);
    setPanel("main");
    setQuery("");
    setSearchOpen(false);
  }

  function resetDraft() {
    if (busy) return;
    const reasoning = resetModelReasoning(selectedModel, model);
    setModel(defaultModel && !isRefusedModel(refusals, defaultModel.id) ? "" : reasoning.model);
    if (status.kind === "slider") setEffort(reasoning.effort);
    setPermission(resetPermissionChoice(permissionOptions, offeredPermission, locked));
  }

  async function commit() {
    if (replyPicker) {
      if (!catalog || provider !== catalog.status || !provider.available) throw new Error("Wait for models to load.");
      if (!selectedModel || !providerRows.some(row => row.active && !row.disabled)) {
        throw new Error("Choose an available account and model.");
      }
      replyPicker.onApply(kind, instance, selectedModel.id);
      return;
    }
    const kindChanged = kind !== baseKind;
    const instanceChanged = instance !== baseInstance;
    const targetChanged = kindChanged || instanceChanged;
    const modelChanged = model !== baseModel;
    const effortChanged = effort !== baseEffort;
    const permissionChanged = offeredPermission !== basePermission;
    if (!targetChanged && !modelChanged && !effortChanged && !permissionChanged) return;
    const targetProvider = providers.find((item) => item.kind === kind);
    if (!thread) {
      const patch: {
        provider?: ProviderKind;
        instance?: string;
        model?: string;
        effort?: string;
        permission?: PermissionMode;
      } = {};
      if (kindChanged) patch.provider = kind as ProviderKind;
      if (instanceChanged) patch.instance = instance;
      if (modelChanged) patch.model = model;
      if (effortChanged) patch.effort = effort;
      if (offeredPermission !== draft.permission && !onlyFullAccess(targetProvider ?? kind)) {
        patch.permission = offeredPermission;
      }
      if (Object.keys(patch).length) setDraft(patch);
      return;
    }
    if (coordinator && (targetChanged || modelChanged || effortChanged)) {
      if (!coordinatorProjectId || !idle) {
        throw new Error("Finish or stop the current turn before changing the Coordinator’s harness.");
      }
      const request: Omit<CoordinatorSwitchHarnessParams, "project_id"> = {
        provider: { kind: kind as ProviderKind, instance },
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        permission_mode: offeredPermission,
      };
      await rpc("coordinator.switch_harness", { project_id: coordinatorProjectId, ...request });
      await Promise.all([refresh(), loadThread(thread.id)]);
      if (targetChanged) {
        const name = targetProvider?.display_name ?? providerDisplayName(kind as ProviderKind);
        showToast(
          kindChanged
            ? `Switched to ${name}`
            : ran && instance === "default"
              ? "Using the CLI account"
              : `Using the ${accountLabel(instance)} account`,
        );
      }
      return;
    }
    if (targetChanged) {
      if (!canSwitchAgent) throw new Error("Finish or stop the current turn to switch agents or accounts.");
      const target = {
        provider: { kind: kind as ProviderKind, instance },
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      };
      rememberArmedSwitch(
        thread.id,
        await rpc("threads.target.set", {
          thread_id: thread.id,
          target,
          inherit_account: false,
        }),
      );
      if (permissionChanged) {
        await rpc("threads.update", { thread_id: thread.id, permission_mode: offeredPermission });
      }
      await Promise.all([refresh(), loadThread(thread.id)]);
      const name = targetProvider?.display_name ?? providerDisplayName(kind as ProviderKind);
      showToast(
        kindChanged
          ? `Switch to ${name} on send`
          : ran && instance === "default"
            ? "Using the CLI account"
            : `Using the ${accountLabel(instance)} account`,
      );
      return;
    }
    const patch: { model?: string; effort?: string; permission_mode?: PermissionMode } = {};
    if (modelChanged) patch.model = model;
    if (effortChanged) patch.effort = effort;
    if (permissionChanged) patch.permission_mode = offeredPermission;
    if (Object.keys(patch).length) {
      await rpc("threads.update", { thread_id: thread.id, ...patch });
      await Promise.all([refresh(), loadThread(thread.id)]);
    }
  }

  async function applyAndClose() {
    if (busy) return;
    const saved = await act(commit);
    if (saved) onClose();
  }

  async function compactConversation() {
    if (!thread || busy || !idle) return;
    await act(async () => {
      await rpc("threads.compact", { thread_id: thread.id });
      await loadThread(thread.id);
      showToast("Compacting the conversation");
    });
  }

  function renderGrabber() {
    if (!showGrabber) return null;
    return (
      <View accessible={false} style={{ alignItems: "center", paddingTop: 10, paddingBottom: 4 }}>
        <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: colors.line }} />
      </View>
    );
  }

  function renderHeader(title: string, closeLabel: string, onBack: () => void) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, minHeight: 48 }}>
        <T variant="headline" accessibilityRole="header" numberOfLines={1} style={{ flex: 1 }}>
          {title}
        </T>
        <IconButton name="xmark" label={closeLabel} onPress={onBack} />
      </View>
    );
  }

  function renderFooter() {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingHorizontal: space.lg,
          paddingTop: space.sm,
          paddingBottom: space.sm,
        }}
      >
        <Tap
          label="Cancel changes"
          onPress={onClose}
          disabled={busy}
          feedback="highlight"
          style={{ minHeight: 44, paddingHorizontal: 10, justifyContent: "center" }}
        >
          <T variant="subhead" tone="secondary">
            Cancel
          </T>
        </Tap>
        <Tap
          label="Reset to defaults"
          onPress={resetDraft}
          disabled={busy}
          feedback="highlight"
          style={{ minHeight: 44, paddingHorizontal: 10, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Icon name="arrow.counterclockwise" size={15} color={colors.secondary} />
          <T variant="subhead" tone="secondary">
            Reset
          </T>
        </Tap>
        <View style={{ flex: 1 }} />
        <Tap
          label="Apply model changes"
          onPress={() => void applyAndClose()}
          disabled={busy || (forReplies && !catalog)}
          feedback="none"
          style={{
            minWidth: 128,
            height: 46,
            borderRadius: radius.full,
            paddingHorizontal: space.xl,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.prominent,
          }}
        >
          {busy || (forReplies && !catalog && !error) ? (
            <Busy color={colors.onProminent} accessibilityLabel="Applying changes" />
          ) : (
            <T variant="label" tone="onProminent" style={{ fontWeight: "600" }}>
              Apply
            </T>
          )}
        </Tap>
      </View>
    );
  }

  function renderTraitChip({
    label,
    icon,
    active,
    locked: traitLocked,
    disabled,
    reason,
    accessibilityLabel,
    onPress,
  }: {
    label: string;
    icon: IconName;
    active: boolean;
    locked?: boolean;
    disabled?: boolean;
    reason?: string | null;
    accessibilityLabel?: string;
    onPress: () => void;
  }) {
    const tone = active ? colors.ink : traitLocked ? colors.muted : colors.ink;
    const fill = active ? (dark ? "#344454A8" : "#FFFFFFC9") : insetFill;
    const content = (
      <View
        style={{
          height: 38,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 10,
          borderRadius: radius.full,
          backgroundColor: fill,
          borderWidth: 1,
          borderColor: active ? (dark ? "#C8EFFFA6" : "#4784AE99") : "transparent",
        }}
      >
        <Icon name={traitLocked ? "lock" : icon} size={15} color={tone} />
        <T variant="footnote" tone={active ? "onProminent" : traitLocked ? "muted" : "ink"} numberOfLines={1} style={{ fontWeight: "600" }}>
          {label}
        </T>
      </View>
    );
    if (traitLocked) {
      return (
        <View
          accessible
          accessibilityLabel={accessibilityLabel ?? `${label}, not available for this model`}
          style={{ height: 44, justifyContent: "center", flexShrink: 0 }}
        >
          {content}
        </View>
      );
    }
    return (
      <Tap
        label={accessibilityLabel ?? `${label}, ${active ? "on" : "off"}${reason ? `. ${reason}` : ""}`}
        selected={active}
        disabled={disabled}
        feedback="none"
        onPress={onPress}
        style={{ height: 44, justifyContent: "center", flexShrink: 0 }}
      >
        {content}
      </Tap>
    );
  }

  function renderPermissionChip() {
    const full = offeredPermission === "full-access";
    const tone = full ? colors.warning : colors.ink;
    return (
      <Tap
        label={`Permission: ${permissionShort}. Change permission mode`}
        disabled={busy}
        feedback="none"
        onPress={() => setPanel("permissions")}
        style={{ flex: 1, minWidth: 0, height: 44, justifyContent: "center" }}
      >
        <View
          style={{
            height: 38,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 10,
            borderRadius: radius.full,
            backgroundColor: full ? colors.warningSoft : insetFill,
          }}
        >
          <Icon name={PERMISSION_ICON[offeredPermission]} size={16} color={tone} />
          <T variant="footnote" tone={full ? "warning" : "ink"} numberOfLines={1} style={{ fontWeight: "600", flex: 1 }}>
            {permissionShort}
          </T>
          <Icon name="chevron.down" size={14} color={full ? colors.warning : colors.secondary} />
        </View>
      </Tap>
    );
  }

  function renderControlsRow() {
    const fastDisabled = busy || !fastNext || !!fastReason;
    const ultraDisabled = busy || !ultraNext || !!ultraReason;
    const fastLabel = fastOn ? "Turn off Fast" : "Turn on Fast";
    const ultraLabel = ultraOn ? "Turn off UltraCode" : "Turn on UltraCode";
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: space.lg,
          paddingTop: 6,
          paddingBottom: 6,
        }}
      >
        {renderTraitChip({
          label: "Fast",
          icon: "bolt",
          active: fastOn,
          locked: fastLocked,
          disabled: fastDisabled,
          reason: fastReason,
          accessibilityLabel: fastLocked ? "Fast, not available for this model" : fastLabel,
          onPress: () => {
            if (fastNext) setModel(fastNext);
          },
        })}
        {renderTraitChip({
          label: "UltraCode",
          icon: "sparkles",
          active: ultraOn,
          locked: ultraLocked,
          disabled: ultraDisabled,
          reason: ultraReason,
          accessibilityLabel: ultraLocked ? "UltraCode, not available for this model" : ultraLabel,
          onPress: () => {
            if (ultraNext) setModel(ultraNext);
          },
        })}
        {renderPermissionChip()}
      </View>
    );
  }

  function renderReasoning() {
    if (status.kind === "slider") {
      return (
        <View style={{ paddingHorizontal: space.lg, paddingTop: 2, paddingBottom: 4 }}>
          <ReasoningSegmented
            options={efforts.map((value) => {
              const refused = value !== "" && refusedEfforts.has(value);
              return {
                value,
                label: effortWord(value),
                disabled: refused,
                reason: refused ? "Not available for this agent" : null,
              };
            })}
            value={efforts.includes(effort) ? effort : ""}
            onChange={(next) => {
              if (!busy) setEffort(next);
            }}
            disabled={busy}
          />
        </View>
      );
    }
    const line = effortStatusLine(status, effortWord);
    if (!line) return null;
    return (
      <View style={{ paddingHorizontal: space.lg, paddingTop: 4, paddingBottom: 6 }}>
        <T variant="footnote" tone="secondary">
          {line}
        </T>
      </View>
    );
  }

  function renderExtraTraits() {
    if (!extraTraits.length) return null;
    return (
      <View style={{ paddingHorizontal: space.lg, paddingTop: 2, paddingBottom: 4, gap: 6 }}>
        {extraTraits.map((parameter) => {
          const toggle = parameterSwitch(parameter);
          const value = selectedTraits[parameter.id] ?? parameter.default;
          if (toggle) {
            const nextValue = value === toggle.on ? toggle.off : toggle.on;
            const reason = selectedModel
              ? traitUnavailableReason(selectedModel, model, parameter.id, nextValue)
              : null;
            const variant = selectedModel ? changeTrait(selectedModel, model, parameter.id, nextValue) : undefined;
            const active = value === toggle.on;
            return (
              <View key={parameter.id} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                {renderTraitChip({
                  label: parameter.label,
                  icon: "square.stack.3d.up",
                  active,
                  disabled: busy || !variant || !!reason,
                  reason,
                  accessibilityLabel: `${parameter.label}, ${active ? "on" : "off"}${reason ? `. ${reason}` : ""}`,
                  onPress: () => {
                    if (variant) setModel(variant.id);
                  },
                })}
                {reason ? (
                  <T variant="caption" tone="secondary" style={{ flex: 1 }} numberOfLines={1}>
                    {reason}
                  </T>
                ) : null}
              </View>
            );
          }
          const selectedValue = value;
          return (
            <View key={parameter.id} style={{ gap: 4 }}>
              <T variant="footnote" tone="secondary">
                {parameter.label}
              </T>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                {parameter.values.map((item) => {
                  const reason = selectedModel
                    ? traitUnavailableReason(selectedModel, model, parameter.id, item.value)
                    : null;
                  const variant = selectedModel
                    ? changeTrait(selectedModel, model, parameter.id, item.value)
                    : undefined;
                  return (
                    <View key={item.value}>
                      {renderTraitChip({
                        label: item.label,
                        icon: "square.stack.3d.up",
                        active: item.value === selectedValue,
                        disabled: busy || !variant || !!reason,
                        reason,
                        accessibilityLabel: `${parameter.label}: ${item.label}${reason ? `. ${reason}` : ""}`,
                        onPress: () => {
                          if (variant) setModel(variant.id);
                        },
                      })}
                    </View>
                  );
                })}
              </View>
            </View>
          );
        })}
      </View>
    );
  }

  function renderModelRow(choice: ModelChoice) {
    const row = catalogRow(choice);
    const isDefault = defaultModel?.id === choice.id;
    const favorite = row ? favoriteForModel(favorites, kind, row, instance) : undefined;
    const starred = !!favorite;
    const checked = selectedModelId === choice.id;
    const refused = !!choice.id && isRefusedModel(refusals, choice.id);
    const favoriteDetail = favorite
      ? [
          favorite.effort ? effortWord(favorite.effort) : null,
          favorite.speed ? "Fast" : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : null;
    const description = [isDefault ? "Default" : null, row?.description, favoriteDetail, multiBackend && row?.provider ? backendLabel(row.provider) : null]
      .filter(Boolean)
      .join(" · ");
    const subtitle = refused ? "Not available for this agent" : choice.custom ? "Custom model ID" : null;
    const starLabel = starred
      ? checked
        ? `Update or remove favorite ${choice.display_name}`
        : `Unstar ${choice.display_name}`
      : `Star ${choice.display_name}`;
    return (
      <Tap
        key={choice.id || "default"}
        label={`${choice.display_name}${description ? `, ${description}` : ""}${checked ? ", selected" : ""}${refused ? ", not available for this agent" : ""}`}
        selected={checked}
        disabled={busy || refused}
        feedback="highlight"
        onPress={() => chooseModel(choice)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.lg,
          minHeight: 48,
          opacity: refused ? 0.5 : 1,
        }}
      >
        {searching && <ProviderMark kind={kind} size={18} />}
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <T variant="callout" tone={refused ? "muted" : "ink"} numberOfLines={1} style={{ flexShrink: 1, fontWeight: "500" }}>
              {choice.display_name}
            </T>
            {isDefault && (
              <View style={{ borderRadius: 12, backgroundColor: dark ? "#BEFA7620" : colors.accentSoft, paddingHorizontal: 8, paddingVertical: 3 }}>
                <T variant="caption" tone="accent" style={{ color: dark ? "#C2FA8C" : colors.accent, fontWeight: "600" }}>Default</T>
              </View>
            )}
          </View>
          {subtitle ? (
            <T variant="footnote" tone="secondary" numberOfLines={1}>
              {subtitle}
            </T>
          ) : null}
        </View>
        <View style={{ width: 24, alignItems: "center", justifyContent: "center" }}>
          {checked ? <Icon name="checkmark" size={18} color={colors.accent} /> : null}
        </View>
        {row ? (
          <Tap
            label={starLabel}
            selected={starred}
            disabled={busy}
            feedback="none"
            hitSlop={8}
            onPress={() => toggleStar(choice)}
            style={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon
              name={starred ? "star.fill" : "star"}
              size={19}
              color={starred ? colors.warning : colors.muted}
            />
          </Tap>
        ) : (
          <View style={{ width: 40, height: 44 }} />
        )}
      </Tap>
    );
  }

  function renderCrossFavorite(entry: FavoriteEntry) {
    const title = entry.row?.display_name ?? entry.favorite.id;
    const inst = entry.favorite.instance ?? "default";
    const key = pickerFavoriteKey(entry.favorite.kind, inst, entry.row?.id ?? entry.favorite.id);
    const detail = [
      entry.agent?.display_name ?? providerDisplayName(entry.favorite.kind as ProviderKind),
      inst !== "default" ? accountLabel(inst, false) : null,
      entry.favorite.effort ? effortWord(entry.favorite.effort) : null,
      entry.favorite.speed ? "Fast" : null,
      entry.unavailableReason ?? (!canSwitchAgent ? "Finish or stop the current turn to switch agents" : null),
    ]
      .filter(Boolean)
      .join(" · ");
    const disabled = busy || !entry.available || !canSwitchAgent;
    return (
      <Tap
        key={`${entry.favorite.kind}/${inst}/${entry.favorite.id}`}
        label={`${title}, favorite on ${detail}`}
        disabled={disabled}
        feedback="highlight"
        onPress={() => chooseCrossFavorite(entry)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.lg,
          minHeight: 48,
          opacity: entry.available ? 1 : 0.5,
        }}
      >
        <ProviderMark kind={entry.favorite.kind} size={18} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="callout" numberOfLines={1} style={{ fontWeight: "500" }}>
            {title}
          </T>
          {detail ? (
            <T variant="footnote" tone="secondary" numberOfLines={1}>
              {detail}
            </T>
          ) : null}
        </View>
        <Tap
          label={`Unstar ${title}`}
          selected
          disabled={busy}
          feedback="none"
          hitSlop={8}
          onPress={() => {
            removeFavorite(entry.favorite);
            setFavoriteTrait(key, undefined);
          }}
          style={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="star.fill" size={19} color={colors.warning} />
        </Tap>
      </Tap>
    );
  }

  function renderMain() {
    const notes: string[] = [];
    if (thread?.subagent) {
      notes.push("A subagent uses its parent's agent and account.");
    } else if (coordinator) {
      notes.push(
        idle
          ? "Changing harnesses keeps this conversation and its agents."
          : "Finish or stop the current turn before changing the Coordinator’s harness.",
      );
    } else if (thread && !idle) {
      notes.push("Finish or stop the current turn to switch agents or accounts.");
    }
    if (fastReason) notes.push(fastReason);
    if (ultraReason) notes.push(ultraReason);
    return (
      <View style={bodyStyle}>
        {!searchOpen && <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: space.lg,
            minHeight: 48,
            gap: 2,
          }}
        >
          <Tap
            label={`Provider ${providerName}${accountChip ? `, account ${accountChip}` : ""}. Change provider and account`}
            disabled={busy || !canSwitchAgent}
            feedback="none"
            onPress={() => setPanel("providers")}
            style={{ flex: 1, minWidth: 0, minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm }}
          >
            <ProviderMark kind={kind} size={22} />
            <T variant="headline" numberOfLines={1} style={{ flexShrink: 1 }}>
              {providerName}
            </T>
            {accountChip ? (
              <View
                style={{
                  maxWidth: 150,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: radius.full,
                  backgroundColor: colors.raised,
                }}
              >
                <T variant="footnote" tone="secondary" numberOfLines={1}>
                  {accountChip}
                </T>
              </View>
            ) : null}
            <Icon name="chevron.down" size={14} color={colors.secondary} />
          </Tap>
          <IconButton
            name="magnifyingglass"
            label="Search models"
            disabled={busy}
            color={colors.secondary}
            size={19}
            onPress={() => setSearchOpen(true)}
          />
          {thread ? (
            <IconButton
              name="chart.bar"
              label="Usage"
              disabled={busy}
              color={colors.secondary}
              size={19}
              onPress={() => {
                setUsageFromMain(true);
                setPanel("usage");
              }}
            />
          ) : null}
        </View>}
        {searchOpen ? (
          <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, paddingVertical: 6 }}>
            <View style={{ flex: 1 }}>
              <SearchField
                value={query}
                onChangeText={setQuery}
                placeholder="Search models"
                fill={colors.raised}
                autoFocus
                onSubmit={() => {
                  if (customId && !visibleModels.length && modelOffered(refusals, customId, model)) {
                    chooseCustom(customId);
                  }
                }}
              />
            </View>
            <IconButton name="xmark" label="Close model search" onPress={closeSearch} />
          </View>
        ) : null}
        <View style={[scrollStyle, {
          marginHorizontal: space.md, marginBottom: space.sm,
          borderRadius: radius.md, borderWidth: 1, borderColor: colors.line, overflow: "hidden",
        }]}>
          <ScrollView
            style={scrollStyle}
            contentContainerStyle={{ paddingTop: 4, paddingBottom: 4 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {favoriteChoices.map(renderModelRow)}
            {otherChoices.map(renderModelRow)}
            {matches.map(({ account, choice }) => (
              <Tap key={account.key + "/" + choice.id}
                label={choice.display_name + ", " + account.providerName}
                disabled={busy || account.disabled}
                feedback="highlight"
                onPress={() => {
                  chooseProviderRow(account);
                  setModel(choice.id);
                  setEffort(choice.default_effort || "");
                  Keyboard.dismiss();
                }}
                style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg,
                  minHeight: 48, gap: space.sm, opacity: account.disabled ? 0.5 : 1 }}>
                <ProviderMark kind={account.kind} size={18} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T variant="callout" numberOfLines={1}>{choice.display_name}</T>
                  <T variant="footnote" tone="secondary" numberOfLines={1}>
                    {[account.providerName, account.accountChip].filter(Boolean).join(" · ")}
                  </T>
                </View>
              </Tap>
            ))}
            {customId && modelOffered(refusals, customId, model) ? (
              <Tap
                label={`Use ${customId}${isRefusedModel(refusals, customId) ? ", not available for this agent" : ""}`}
                disabled={busy || isRefusedModel(refusals, customId)}
                feedback="highlight"
                onPress={() => chooseCustom(customId)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.lg,
                  minHeight: 48,
                }}
              >
                <Icon name="cpu" size={17} color={colors.secondary} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T variant="callout" numberOfLines={1} style={{ fontWeight: "500" }}>
                    Use “{customId}”
                  </T>
                  {isRefusedModel(refusals, customId) ? (
                    <T variant="footnote" tone="secondary">
                      Not available for this agent
                    </T>
                  ) : null}
                </View>
              </Tap>
            ) : null}
            {visibleModels.length === 0 && matches.length === 0 && !customId && shownCrossFavorites.length === 0 ? (
              <T variant="footnote" tone="secondary" style={{ paddingHorizontal: space.lg, paddingVertical: 14 }}>
                {searching ? `No models match “${query.trim()}”` : "No models listed. Search for an exact model ID."}
              </T>
            ) : null}
            {shownCrossFavorites.length > 0 ? (
              <>
                <View
                  style={{
                    height: StyleSheet.hairlineWidth,
                    backgroundColor: colors.line,
                    marginHorizontal: space.lg,
                    marginVertical: 4,
                  }}
                />
                <T
                  variant="caption"
                  tone="secondary"
                  style={{ paddingHorizontal: space.lg, paddingTop: 4, paddingBottom: 2, fontWeight: "600" }}
                >
                  Other favorites
                </T>
                {shownCrossFavorites.map(renderCrossFavorite)}
              </>
            ) : null}
          </ScrollView>
        </View>
        {!searchOpen && <>
          {!replyPicker && <>
            {renderReasoning()}
            {renderExtraTraits()}
            {renderControlsRow()}
            {notes.length > 0 ? (
              <T variant="caption" tone="secondary" style={{ paddingHorizontal: space.lg, paddingBottom: space.sm }}>
                {notes.join(" ")}
              </T>
            ) : null}
          </>}
          <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />
          {renderFooter()}
        </>}
      </View>
    );
  }

  function renderProviders() {
    return (
      <View style={bodyStyle}>
        {renderHeader("Providers", "Close provider list", () => setPanel("main"))}
        <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />
        <ScrollView
          style={scrollStyle}
          contentContainerStyle={{ paddingVertical: 6 }}
          showsVerticalScrollIndicator={false}
        >
          {providerRows.length === 0 ? (
            <T variant="footnote" tone="secondary" style={{ paddingHorizontal: space.lg, paddingVertical: 14 }}>
              No agents available on this computer.
            </T>
          ) : (
            providerRows.map((row) => {
              const subtitle = coordinator
                ? coordinatorEditsEnforced(row.kind)
                  ? "Can't edit files; delegates edits"
                  : `Edits not blocked on ${row.providerName}`
                : row.subtitle;
              return (
                <Tap
                  key={row.key}
                  label={`${row.providerName}${row.accountChip ? `, ${row.accountChip}` : ""}${row.active ? ", selected" : ""}${row.disabled ? ", unavailable" : ""}`}
                  selected={row.active}
                  disabled={row.disabled || busy}
                  feedback="highlight"
                  onPress={() => chooseProviderRow(row)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    paddingHorizontal: space.lg,
                    minHeight: 48,
                    opacity: row.disabled ? 0.45 : 1,
                  }}
                >
                  <ProviderMark kind={row.kind} size={20} />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
                      <T variant="callout" numberOfLines={1} style={{ fontWeight: "500", flexShrink: 1 }}>
                        {row.providerName}
                      </T>
                      {row.accountChip ? (
                        <View
                          style={{
                            maxWidth: 170,
                            paddingHorizontal: 10,
                            paddingVertical: 3,
                            borderRadius: radius.full,
                            backgroundColor: colors.raised,
                          }}
                        >
                          <T variant="footnote" tone="secondary" numberOfLines={1}>
                            {row.accountChip}
                          </T>
                        </View>
                      ) : null}
                    </View>
                    {subtitle ? (
                      <T variant="footnote" tone="secondary" numberOfLines={1}>
                        {subtitle}
                      </T>
                    ) : null}
                  </View>
                  <View style={{ width: 20, alignItems: "center" }}>
                    {row.active ? <Icon name="checkmark" size={18} color={colors.accent} /> : null}
                  </View>
                </Tap>
              );
            })
          )}
        </ScrollView>
      </View>
    );
  }

  function renderPermissions() {
    const lockNote = permissionLockNote(provider ?? (kind as ProviderKind));
    return (
      <View style={bodyStyle}>
        {renderHeader("Permissions", "Close permissions", initialPanel === "permissions" ? onClose : () => setPanel("main"))}
        <ScrollView
          style={scrollStyle}
          contentContainerStyle={{ paddingBottom: 2 }}
          showsVerticalScrollIndicator={false}
        >
          {permissionOptions.map((option, index) => (
            <Tap
              key={option.value}
              label={`${option.short}. ${option.refused ? "Not available for this agent" : option.detail}${offeredPermission === option.value ? ", selected" : ""}`}
              selected={offeredPermission === option.value}
              disabled={busy || locked || option.refused}
              feedback="highlight"
              onPress={() => {
                setPermission(option.value);
                setPanel("main");
              }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
                paddingHorizontal: space.lg,
                paddingVertical: 10,
                minHeight: 60,
                borderBottomWidth: index < permissionOptions.length - 1 ? StyleSheet.hairlineWidth : 0,
                borderBottomColor: colors.line,
              }}
            >
              <Icon
                name={PERMISSION_ICON[option.value]}
                size={20}
                color={option.value === "full-access" ? colors.warning : option.refused ? colors.muted : colors.ink}
              />
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <T
                  variant="subhead"
                  tone={option.value === "full-access" ? "warning" : option.refused ? "muted" : "ink"}
                  numberOfLines={1}
                  style={{ fontWeight: "600" }}
                >
                  {option.short}
                </T>
                <T variant="footnote" tone="secondary" numberOfLines={2}>
                  {option.refused ? "Not available for this agent" : option.detail}
                </T>
              </View>
              <View style={{ width: 20, alignItems: "center" }}>
                {offeredPermission === option.value ? (
                  <Icon name="checkmark" size={18} color={colors.accent} />
                ) : null}
              </View>
            </Tap>
          ))}
        </ScrollView>
        {lockNote ? (
          <T variant="caption" tone="secondary" style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
            {lockNote}
          </T>
        ) : null}
        {renderControlsRow()}
        <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />
        {renderFooter()}
      </View>
    );
  }

  function renderUsage() {
    return (
      <View style={bodyStyle}>
        {renderHeader("Usage", "Close usage", () => {
          if (usageFromMain) {
            setUsageFromMain(false);
            setPanel("main");
          } else {
            onClose();
          }
        })}
        <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />
        <ScrollView
          style={scrollStyle}
          contentContainerStyle={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.md }}
          showsVerticalScrollIndicator={false}
        >
          {thread ? (
            <>
              <View style={{ gap: 4 }}>
                <T variant="title">
                  {context
                    ? `${Math.round(fraction * 100)}% used`
                    : meter === "unknown"
                      ? "Unknown after compaction"
                      : meter === "cleared"
                        ? "Cleared"
                        : "Not reported yet"}
                </T>
                <T variant="footnote" tone="secondary">
                  {context
                    ? `${context.used_tokens.toLocaleString()} of ${context.window_tokens.toLocaleString()} tokens${autoMark ? ` · ${autoMark.label}` : ""}`
                    : meter
                      ? "It updates on the next reply."
                      : "The agent reports its context window after its first turn."}
                </T>
                {context ? (
                  <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.line, marginTop: 6 }}>
                    <View
                      style={{
                        width: `${Math.round(fraction * 100)}%`,
                        height: 4,
                        borderRadius: 2,
                        backgroundColor: colors.secondary,
                      }}
                    />
                    {autoMark ? (
                      <View
                        style={{
                          position: "absolute",
                          left: `${autoMark.fraction * 100}%`,
                          top: -2,
                          width: 2,
                          height: 8,
                          borderRadius: 1,
                          backgroundColor: colors.warning,
                        }}
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
              <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />
              <Tap
                label="Compact conversation. Summarize earlier turns to free context"
                disabled={busy || !idle}
                feedback="highlight"
                onPress={() => void compactConversation()}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  minHeight: 44,
                  borderRadius: radius.sm,
                }}
              >
                <Icon name="arrow.down.right.and.arrow.up.left" size={18} color={colors.ink} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T variant="subhead" style={{ fontWeight: "500" }}>
                    Compact conversation
                  </T>
                  <T variant="footnote" tone="secondary">
                    Summarize earlier turns to free context
                  </T>
                </View>
              </Tap>
              {usage?.limits?.length ? (
                <>
                  <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />
                  <T variant="sectionHeader" tone="secondary" accessibilityRole="header">
                    Plan limits
                  </T>
                  {usage.limits.map((limit) => (
                    <View key={limit.name} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <T variant="subhead" numberOfLines={1}>
                          {limitLabel(limit)}
                        </T>
                        <T variant="footnote" tone="secondary">
                          {[
                            limit.resets_at
                              ? `Resets ${new Date(limit.resets_at * 1000).toLocaleString(undefined, {
                                  weekday: "short",
                                  hour: "numeric",
                                  minute: "2-digit",
                                })}`
                              : limit.resets_text
                                ? `Resets ${limit.resets_text}`
                                : null,
                            limitPace(limit, Date.now())?.label,
                          ]
                            .filter(Boolean)
                            .join(" · ") || undefined}
                        </T>
                      </View>
                      <T variant="callout" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
                        {`${Math.round(limit.used_percent)}%`}
                      </T>
                    </View>
                  ))}
                </>
              ) : null}
            </>
          ) : (
            <T variant="subhead" tone="secondary">
              The agent reports its context window after its first turn.
            </T>
          )}
        </ScrollView>
      </View>
    );
  }

  return (
    <View
      style={[
        { paddingBottom: bottomInset },
        fill ? { flex: 1 } : { flexShrink: 1 },
      ]}
    >
      {renderGrabber()}
      {error ? (
        <View style={{ paddingHorizontal: space.lg, paddingTop: 2 }}>
          <ErrorBanner error={error} />
        </View>
      ) : null}
      <Animated.View
        key={panel}
        style={bodyStyle}
        entering={firstPanel.current ? undefined : (panel === "main" ? FadeInLeft : FadeInRight).duration(155)}
      >
        {panel === "providers" ? renderProviders()
          : panel === "permissions" ? renderPermissions()
          : panel === "usage" ? renderUsage()
          : renderMain()}
      </Animated.View>
    </View>
  );
}

/** The reasoning capsule: Default + the model's actual effort tiers. */
function ReasoningSegmented({
  options,
  value,
  onChange,
  disabled,
}: {
  options: readonly { value: string; label: string; disabled?: boolean; reason?: string | null }[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const { colors, dark } = useTheme();
  const reduced = useReducedMotion();
  const rail = useRef<ScrollView>(null);
  const [width, setWidth] = useState(0);
  const [frames, setFrames] = useState<Record<string, { x: number; width: number }>>({});
  const active = frames[value];
  useEffect(() => {
    if (width && active) {
      rail.current?.scrollTo({ x: Math.max(0, active.x + (active.width - width) / 2), animated: !reduced });
    }
  }, [width, active, reduced]);
  return (
    <View style={{ borderRadius: radius.full, overflow: "hidden", backgroundColor: colors.raised }}>
      <ScrollView
        ref={rail}
        horizontal
        onLayout={event => setWidth(event.nativeEvent.layout.width)}
        showsHorizontalScrollIndicator={false}
        accessibilityRole="radiogroup"
        accessibilityLabel="Reasoning effort"
        contentContainerStyle={{ flexGrow: 1, padding: 3 }}
      >
        {options.map(option => {
          const selected = option.value === value;
          return (
            <View
              key={option.value || "default"}
              style={{ flexGrow: 1 }}
              onLayout={event => {
                const layout = event.nativeEvent.layout;
                setFrames(old => ({ ...old, [option.value]: layout }));
              }}
            >
              <Tap
                label={option.reason ? option.label + ", not available for this agent" : option.label}
                selected={selected}
                disabled={disabled || option.disabled}
                feedback="none"
                onPress={() => onChange(option.value)}
                style={{
                  minHeight: 40, paddingHorizontal: 14, alignItems: "center", justifyContent: "center",
                  borderRadius: radius.full, backgroundColor: selected ? colors.surface : "transparent",
                  borderWidth: 1, borderColor: selected ? (dark ? "#FFFFFF44" : colors.line) : "transparent",
                }}
              >
                <T variant="footnote" tone={selected ? "ink" : "secondary"} style={{ fontWeight: selected ? "600" : "400" }}>
                  {option.label}
                </T>
              </Tap>
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

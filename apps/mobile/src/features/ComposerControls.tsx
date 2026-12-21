import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { limitPace } from "../../../../packages/koko-client/src/limitPace";
import { limitLabel } from "../../../../packages/koko-client/src/limitLabel.ts";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { CSS_EASE_OUT, DURATION } from "../components/liquid/motion";
import type { IconName } from "../ui/icons";
import Svg, { Circle, Line } from "react-native-svg";
import { router } from "expo-router";
import { useComposerProviders } from "../state/machineProviders";
import { setDraft, useDraft } from "../state/draft";
import { accountLabel } from "../state/accountLabel";
import { accountMenuRows } from "../state/accountMenu";
import { loadAccounts, useAccounts } from "../state/accounts";
import type { CoordinatorSwitchHarnessParams, PermissionMode, PickerRefusals, ProviderStatus, Thread } from "../state/protocol";
import { NO_REFUSALS, isRefusedMode, isRefusedModel, modeOffered, modelOffered, offerableEfforts, refusedEffortsFor } from "../../../../packages/koko-client/src/pickerRefusals";
import { effortStatus, effortStatusLine } from "../../../../packages/koko-client/src/effortStatus";
import { coordinatorEditsEnforced } from "../../../../packages/koko-client/src/coordinator";
import { providerDisplayName } from "../state/protocol";
import {
  errorText,
  loadThread,
  refresh,
  rpc,
  useThreadValue,
} from "../state/runtime";
import { Icon, T, Tap, styles, ErrorBanner } from "../ui/primitives";
import { Busy } from "../ui/Busy";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../ui/List";
import { SearchField } from "../ui/Search";
import { Toggle } from "../ui/Toggle";
import { showToast } from "../ui/Toast";
import type { MenuItem } from "../ui/menuModel";
import { ProviderMark } from "../ui/ProviderMark";
import { useLayout } from "../state/layout";
import { rememberArmedSwitch } from "../state/armedSwitch";
import { radius, space, useTheme } from "../ui/theme";
import type { ThreadState } from "../state/transcript";
import {
  backendLabel,
  catalogBackends,
  changeTrait,
  favoriteEffort,
  favoriteForModel,
  favoriteSpeedVariant,
  findModel,
  isFastParameter,
  indexModelChoices,
  modelChoices,
  parameterSwitch,
  selectedVariant,
  traitUnavailableReason,
  traitValues,
  triggerTraits,
  type ModelChoice,
} from "../../../../packages/koko-client/src/models";
import { useFavoriteModels } from "../state/favoriteModels";
import { useSettings } from "../state/settings";
import { autoCompactMark, canCompactThread } from "../../../../packages/koko-client/src/compaction";
import { favoriteEntries, favoriteRowsInOrder, type FavoriteEntry } from "../state/favoriteModelsModel";
import { onlyFullAccess, permissionLockNote, permissionModeFor } from "../../../../packages/koko-client/src/permissionModes";
const selectUsage = (state: ThreadState) => state.providerUsage;
const selectCommands = (state: ThreadState) => state.providerCommands;

const modes: { value: PermissionMode; label: string; detail: string }[] = [
  {
    value: "supervised",
    label: "Ask before acting",
    detail: "Review commands and edits before they run.",
  },
  {
    value: "accept-edits",
    label: "Allow edits",
    detail: "Allow file edits; ask before running commands.",
  },
  {
    value: "auto",
    label: "Automatic",
    detail: "Let the agent decide when to ask.",
  },
  {
    value: "full-access",
    label: "Full access",
    detail: "Allow commands and edits without asking.",
  },
];
function permissionChoices(kind: string, sessionId?: string | null) {
  if (kind !== "cursor" || (sessionId && !sessionId.startsWith("cursor-sdk:"))) return modes;
  return modes.filter((m) => m.value === "auto" || m.value === "full-access").map((m) => m.value === "auto"
    ? { ...m, label: "Auto-review", detail: "Run in Cursor’s sandbox with automatic review; no approval prompts." }
    : { ...m, detail: "Disable Cursor’s sandbox and automatic review." });
}
export function ComposerControls({
  thread,
  disabled,
  leading,
  trailing,
}: {
  thread?: Thread | null;
  disabled?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const draft = useDraft();
  const usage = useThreadValue(thread?.id ?? "", selectUsage);
  const { colors } = useTheme();
  const kind = thread?.provider.kind ?? draft.provider;
  const providers = useComposerProviders(thread);
  const provider = providers.find((p) => p.kind === kind);
  const model = thread ? thread.model : draft.model;
  const effort = thread ? thread.effort : draft.effort;
  // Antigravity on `-p` only runs in Full access, whatever the draft or the last agent had.
  const locked = onlyFullAccess(provider ?? kind);
  const mode = locked ? "full-access" : (thread?.permission_mode ?? draft.permission);
  const selectedModel = findModel(provider?.models ?? [], model);
  const modelLabel =
    selectedModel?.display_name || model || providerDisplayName(kind);
  const context = usage?.context;
  const fraction =
    context && context.window_tokens > 0
      ? Math.max(0, Math.min(1, context.used_tokens / context.window_tokens))
      : 0;
  const { settings } = useSettings();
  const autoMark = autoCompactMark(settings?.compaction?.auto_compact_tokens?.[kind], context?.window_tokens);
  const effortLabel = effort
    ? effort.charAt(0).toUpperCase() + effort.slice(1)
    : "";
  const traits = triggerTraits(selectedModel, model);
  const traitLabel = [traits.fast ? "Fast" : null, ...traits.labels].filter(Boolean).join(" · ");
  const compactModel = modelLabel.replace(/^GPT[- ]?/i, "");
  const permissionLabel =
    permissionChoices(kind, thread?.provider_session_id).find((item) => item.value === mode)?.label ?? mode;
  const { wide } = useLayout();
  function openOptions(section: "model" | "permissions" | "usage") {
    router.push({
      pathname: "/composer-options",
      params: { section, ...(thread ? { threadId: thread.id } : {}) },
    });
  }
  return (
    <View style={[styles.line, { gap: 0 }]}>
      {leading}
      <Tap
        label={`Permissions: ${permissionLabel}`}
        disabled={disabled}
        onPress={() => openOptions("permissions")}
        style={{ width: 44, alignItems: "center" }}
      >
        <Icon
          name={mode === "supervised" ? "lock" : mode === "full-access" ? "lock.open" : "lock.shield"}
          size={19}
          color={mode === "full-access" ? colors.warning : colors.secondary}
        />
      </Tap>
      {/* Context only when it matters (≥ 50 %), with its number: a bare ring at low
          usage read as an activity spinner (ux-thread H10). */}
      {thread && fraction >= 0.5 && (
        <Tap
          label={`Context ${Math.round(fraction * 100)} percent used. Open usage`}
          disabled={disabled}
          onPress={() => openOptions("usage")}
          style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.xs }}
        >
          <Svg width={18} height={18} viewBox="0 0 20 20">
            <Circle cx={10} cy={10} r={7.5} stroke={colors.line} strokeWidth={2.5} fill="none" />
            <Circle
              cx={10}
              cy={10}
              r={7.5}
              stroke={fraction >= 0.85 ? colors.warning : colors.secondary}
              strokeWidth={2.5}
              fill="none"
              strokeLinecap="round"
              strokeDasharray={`${fraction * 47.124} 47.124`}
              rotation={-90}
              origin="10, 10"
            />
            {autoMark ? (
              <Line x1={10} y1={1.2} x2={10} y2={3.4} stroke={colors.warning} strokeWidth={2} strokeLinecap="round" rotation={autoMark.fraction * 360} origin="10, 10" />
            ) : null}
          </Svg>
          <T variant="caption" tone={fraction >= 0.85 ? "warning" : "secondary"} style={{ fontVariant: ["tabular-nums"] }}>
            {Math.round(fraction * 100)}%
          </T>
        </Tap>
      )}
      {/* On tablet the model chip sits at the trailing edge next to Send; on the
          phone it fills the middle. */}
      {wide && <View style={{ flex: 1 }} />}
      <Tap
        label={`${modelLabel}${effort ? `, ${effort} effort` : ""}${traitLabel ? `, ${traitLabel}` : ""}. Change model and reasoning`}
        disabled={disabled}
        onPress={() => openOptions("model")}
        style={[
          styles.line,
          {
            minWidth: 0,
            paddingHorizontal: 8,
            gap: 6,
            ...(wide ? { flexShrink: 1 } : { flex: 1 }),
          },
        ]}
      >
        <ProviderMark kind={kind} size={16} />
        <T variant="footnote" numberOfLines={1} style={{ flexShrink: 1 }}>
          {compactModel}
          {effortLabel || traitLabel ? (
            <T variant="footnote" tone="secondary">
              {" "}
              {[effortLabel, traitLabel].filter(Boolean).join(" · ")}
            </T>
          ) : null}
        </T>
      </Tap>
      {trailing}
    </View>
  );
}

const effortWord = (effort: string | null | undefined) =>
  effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : "Default";

/**
 * The Agent & model sheet (user review: `user-screens/12.png`). A grouped sheet:
 * the agent, account, effort and model traits as value rows that open menus, then
 * the model list as selectable rows with descriptions and a checkmark, a search
 * field, and a custom model ID as the secondary last row. Permissions and Usage
 * use the same rows.
 */
export function ComposerOptions({
  thread,
  section: open,
  top,
}: {
  thread?: Thread | null;
  section: "permissions" | "model" | "usage";
  /** Drawn first inside the sheet's scroll view (the section control). */
  top?: ReactNode;
}) {
  const draft = useDraft();
  const usage = useThreadValue(thread?.id ?? "", selectUsage);
  const commands = useThreadValue(thread?.id ?? "", selectCommands);
  const { colors } = useTheme();
  const kind = thread?.provider.kind ?? draft.provider;
  const instance = thread?.provider.instance ?? draft.instance ?? "default";
  const ran = !!thread?.provider_session_id;
  const providers = useComposerProviders(thread);
  const provider = providers.find((p) => p.kind === kind);
  const model = thread ? thread.model : draft.model;
  const effort = thread ? thread.effort : draft.effort;
  // Antigravity on `-p` only runs in Full access, whatever the draft or the last agent had.
  const locked = onlyFullAccess(provider ?? kind);
  const mode = locked ? "full-access" : (thread?.permission_mode ?? draft.permission);
  const selectedModel = findModel(provider?.models ?? [], model);
  const context = usage?.context;
  const fraction =
    context && context.window_tokens > 0
      ? Math.min(1, context.used_tokens / context.window_tokens)
      : 0;
  const { settings } = useSettings();
  const autoMark = autoCompactMark(settings?.compaction?.auto_compact_tokens?.[kind], context?.window_tokens);
  const meter = useThreadValue(thread?.id ?? "", (state: ThreadState) => state.contextMeter);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  // Values this agent definitively refused (#337), re-read when the sheet
  // opens and after a failed change, so they stop being offered.
  const [refusals, setRefusals] = useState<PickerRefusals>(NO_REFUSALS);
  const projectId = thread?.project_id ?? (draft.projectId || undefined);
  const refreshRefusals = useCallback(() => {
    void rpc("picker.refusals", {
      provider: { kind, instance },
      ...(projectId ? { project_id: projectId } : {}),
      ...(thread?.provider_session_id ? { session_id: thread.provider_session_id } : {}),
    })
      .then(setRefusals)
      .catch(() => setRefusals(NO_REFUSALS));
  }, [kind, instance, projectId, thread?.provider_session_id]);
  useEffect(refreshRefusals, [refreshRefusals]);
  const coordinator = !!thread?.coordinator_project_id;
  const idle = !thread || thread.status === "idle" || thread.status === "failed";
  // A provider subagent's harness and model belong to its parent.
  const canSwitchAgent = !thread?.subagent && idle;
  const { favorites, toggleFavorite, removeFavorite } = useFavoriteModels();
  // The account menu reads the accounts list for identity and sign-in state;
  // listing probes each account, so it loads once when the sheet opens.
  const { accounts: accountSummaries } = useAccounts();
  useEffect(() => {
    if (open === "model") void loadAccounts();
  }, [open]);
  const { models: allChoices, customId } = modelChoices(provider?.models ?? [], model, modelQuery);
  const visibleModels = allChoices.filter((choice) => !choice.id || modelOffered(refusals, choice.id, selectedModel?.id ?? model));
  // Starred models surface first: their own section when browsing, ahead of
  // the other matches when searching. A choice only carries a star when it
  // resolves to a catalog row (the Agent default and custom IDs have none).
  const byId = useMemo(() => indexModelChoices(provider?.models ?? []), [provider?.models]);
  const catalogRow = (choice: ModelChoice) => byId.get(choice.id);
  const starredRows = favoriteRowsInOrder(
    visibleModels.flatMap((choice) => {
      const row = catalogRow(choice);
      return row ? [row] : [];
    }),
    favorites,
    kind,
    instance,
  ).favorites;
  const favoriteChoices = starredRows.flatMap((row) => {
    const choice = visibleModels.find((item) => catalogRow(item) === row);
    return choice ? [choice] : [];
  });
  const otherChoices = visibleModels.filter((choice) => !favoriteChoices.includes(choice));
  const searching = modelQuery.trim().length > 0;
  // Favorites pinned under another agent or account: listed with their agent named, choosable in
  // one tap, and kept visible (marked unavailable) when their agent, account, or model is gone.
  const crossFavorites = favoriteEntries(favorites, providers).filter(
    (entry) => entry.favorite.kind !== kind || (entry.favorite.instance ?? "default") !== instance,
  );
  const shownCrossFavorites = searching
    ? crossFavorites.filter((entry) =>
        `${entry.row?.display_name ?? entry.favorite.id} ${entry.agent?.display_name ?? entry.favorite.kind}`
          .toLowerCase()
          .includes(modelQuery.trim().toLowerCase()),
      )
    : crossFavorites;
  // One harness can route the same model name through several backends.
  const multiBackend = catalogBackends(provider?.models ?? []).length > 1;
  const catalogEfforts =
    (selectedVariant(selectedModel, model)?.efforts?.length
      ? selectedVariant(selectedModel, model)!.efforts
      : selectedModel?.efforts) ??
    provider?.supported_efforts ??
    [];
  const { steps: effortSteps, refused: refusedEfforts } = offerableEfforts(
    catalogEfforts,
    refusals,
    [selectedVariant(selectedModel, model)?.id, selectedModel?.id, model],
    effort,
  );
  const efforts = ["", ...effortSteps];
  // When no effort choice applies, the row stays and names why: no tier
  // information from the connection, one fixed tier, or no tiers to choose.
  const status = effortStatus({
    catalog: catalogEfforts,
    steps: effortSteps.filter((step) => !refusedEfforts.has(step)),
    reported: selectedModel?.efforts_reported,
    refusedNone: refusedEffortsFor(refusals, [selectedVariant(selectedModel, model)?.id, selectedModel?.id, model]).none,
  });
  const traits = selectedModel?.parameters ?? [];
  const values = traitValues(selectedModel, model);

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await work();
      return true;
    } catch (cause) {
      setError(errorText(cause, "change that setting"));
      // The agent may just have refused this value; re-read its memory.
      refreshRefusals();
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function switchCoordinator(request: Omit<CoordinatorSwitchHarnessParams, "project_id">) {
    if (!thread?.coordinator_project_id || !idle) throw new Error("Finish or stop the current turn before changing the Coordinator’s harness.");
    await rpc("coordinator.switch_harness", { project_id: thread.coordinator_project_id, ...request });
    await Promise.all([refresh(), loadThread(thread.id)]);
  }
  /** Agent or account for this thread or the next new chat (parity P1-10). */
  async function chooseTarget(next: ProviderStatus, nextInstance?: string) {
    const inst = nextInstance ?? (next.instances.includes("default") ? "default" : next.instances[0] ?? "default");
    if (next.kind === kind && inst === instance) return;
    const permission = next.supported_permission_modes.includes(mode) ? mode : next.supported_permission_modes[0] ?? "supervised";
    if (!thread) {
      setDraft({ provider: next.kind, instance: inst, ...(next.kind !== kind ? { model: "", effort: "" } : {}), ...(onlyFullAccess(next) ? {} : { permission }) });
      setModelQuery("");
      return;
    }
    await act(async () => {
      if (coordinator) await switchCoordinator({ provider: { kind: next.kind, instance: inst }, permission_mode: permission });
      else {
        rememberArmedSwitch(thread.id, await rpc("threads.target.set", {
          thread_id: thread.id,
          target: { provider: { kind: next.kind, instance: inst }, ...(next.kind === kind ? { model, effort } : {}) },
          inherit_account: false,
        }));
        await Promise.all([refresh(), loadThread(thread.id)]);
      }
      showToast(next.kind === kind ? (ran && inst === "default" ? "Using the CLI account" : `Using the ${accountLabel(inst)} account`) : coordinator ? `Switched to ${next.display_name}` : `Switch to ${next.display_name} on send`);
    });
    setModelQuery("");
  }
  async function update(patch: { model?: string; effort?: string; permission_mode?: PermissionMode }) {
    if (!thread) {
      setDraft({
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.permission_mode ? { permission: patch.permission_mode } : {}),
      });
      return true;
    }
    return act(async () => {
      if (thread.coordinator_project_id && (patch.model !== undefined || patch.effort !== undefined)) {
        const nextModel = patch.model !== undefined ? patch.model || undefined : thread.model || undefined;
        const nextEffort = patch.effort !== undefined ? patch.effort || undefined : patch.model !== undefined ? undefined : thread.effort || undefined;
        await switchCoordinator({
          provider: thread.provider,
          ...(nextModel ? { model: nextModel } : {}),
          ...(nextEffort ? { effort: nextEffort } : {}),
          permission_mode: thread.permission_mode,
        });
      } else {
        await rpc("threads.update", { thread_id: thread.id, ...patch });
        await Promise.all([refresh(), loadThread(thread.id)]);
      }
    });
  }
  const chooseModel = (id: string, defaultEffort?: string | null, custom?: boolean) => {
    // A favorite restores its stored combination: speed picks the variant,
    // effort wins over the model default. A stored value the model no
    // longer offers, or the agent refused, falls back to the default.
    const row = !custom && id ? findModel(provider?.models ?? [], id) : undefined;
    const favorite = row ? favoriteForModel(favorites, kind, row, instance) : undefined;
    const speedVariant = row ? favoriteSpeedVariant(row, id, favorite) : undefined;
    const offered = row
      ? offerableEfforts(
          (speedVariant?.efforts?.length ? speedVariant.efforts : row.efforts) ?? [],
          refusals,
          [speedVariant?.id, row.id, id],
          null,
        ).steps
      : [];
    const stored = favoriteEffort(favorite, offered);
    return void update({
      model: speedVariant?.id ?? id,
      ...(!custom && (!thread || provider?.supports_effort_switch)
        ? { effort: stored ?? speedVariant?.default_effort ?? defaultEffort ?? "" }
        : {}),
    }).then((saved) => {
      if (saved && custom) {
        setModelQuery("");
        Keyboard.dismiss();
      }
    });
  };
  /** One tap on a favorite from another agent or account: agent, account, model, effort, and speed together. */
  const chooseFavorite = (entry: FavoriteEntry) => {
    if (!entry.available || !entry.agent || !entry.row || busy || !canSwitchAgent) return;
    const target = providers.find((item) => item.kind === entry.favorite.kind);
    if (!target) return;
    const inst = entry.favorite.instance ?? "default";
    const row = findModel(target.models ?? [], entry.row.id) ?? entry.row;
    const speedVariant = favoriteSpeedVariant(row, row.id, entry.favorite);
    const offered = (speedVariant?.efforts?.length ? speedVariant.efforts : row.efforts) ?? [];
    const stored = favoriteEffort(entry.favorite, offered);
    const chosenModel = speedVariant?.id ?? row.id;
    const chosenEffort = stored ?? speedVariant?.default_effort ?? row.default_effort ?? "";
    const permission = target.supported_permission_modes.includes(mode) ? mode : target.supported_permission_modes[0] ?? "supervised";
    if (!thread) {
      setDraft({
        provider: target.kind,
        instance: inst,
        model: chosenModel,
        effort: chosenEffort,
        ...(onlyFullAccess(target) ? {} : { permission }),
      });
      setModelQuery("");
      return;
    }
    void act(async () => {
      if (coordinator)
        await switchCoordinator({
          provider: { kind: target.kind, instance: inst },
          model: chosenModel,
          ...(chosenEffort ? { effort: chosenEffort } : {}),
          permission_mode: permission,
        });
      else {
        rememberArmedSwitch(thread.id, await rpc("threads.target.set", {
          thread_id: thread.id,
          target: { provider: { kind: target.kind, instance: inst }, model: chosenModel, effort: chosenEffort },
          inherit_account: false,
        }));
        await Promise.all([refresh(), loadThread(thread.id)]);
      }
      showToast(`Switch to ${target.display_name} on send`);
    });
    setModelQuery("");
  };
  const crossFavoriteRow = (entry: FavoriteEntry) => {
    const title = entry.row?.display_name ?? entry.favorite.id;
    const inst = entry.favorite.instance ?? "default";
    const detail = [
      entry.agent?.display_name ?? providerDisplayName(entry.favorite.kind),
      inst !== "default" ? accountLabel(inst, false) : null,
      entry.favorite.effort ? effortWord(entry.favorite.effort) : null,
      entry.favorite.speed ? "Fast" : null,
      entry.unavailableReason ?? (!canSwitchAgent ? "Finish or stop the current turn to switch agents" : null),
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <ListRow
        key={`${entry.favorite.kind}/${inst}/${entry.favorite.id}`}
        title={title}
        subtitle={detail || undefined}
        leading={<ProviderMark kind={entry.favorite.kind} size={22} />}
        disabled={busy || !entry.available || !canSwitchAgent}
        dimmed={!entry.available}
        label={`${title}, favorite on ${detail}`}
        onPress={() => chooseFavorite(entry)}
        trailing={
          <Tap
            label={`Unstar ${title}`}
            selected
            disabled={busy}
            feedback="none"
            hitSlop={8}
            onPress={() => removeFavorite(entry.favorite)}
            style={{ width: 36, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="star.fill" size={19} color={colors.warning} />
          </Tap>
        }
      />
    );
  };
  const modelRow = (m: ModelChoice) => {
    const row = catalogRow(m);
    const favorite = row ? favoriteForModel(favorites, kind, row, instance) : undefined;
    const starred = !!favorite;
    const checked = selectedModelId === m.id;
    const refused = !!m.id && isRefusedModel(refusals, m.id);
    const rowFast = row?.parameters?.find(isFastParameter);
    const fastOn = !!favorite?.speed && !!rowFast && parameterSwitch(rowFast)?.on === favorite.speed;
    const favoriteDetail = favorite
      ? [favorite.effort ? effortWord(favorite.effort) : null, fastOn ? "Fast" : null].filter(Boolean).join(" · ") || null
      : null;
    // Starring the selected model captures its effort and speed; starring
    // another captures the current effort when that model offers it.
    // Re-starring the selected favorite with a changed combination updates
    // it; any other star on a favorite removes it.
    const currentEffort = effort || selectedModel?.default_effort || null;
    const selectedFast = selectedModel?.parameters?.find(isFastParameter);
    const currentSpeed = selectedFast ? values[selectedFast.id] : undefined;
    const offered = row ? [...(row.efforts ?? []), ...(row.variants ?? []).flatMap((variant) => variant.efforts ?? [])] : [];
    const starConfig = checked
      ? { effort: currentEffort, speed: currentSpeed }
      : !starred && currentEffort && offered.includes(currentEffort)
        ? { effort: currentEffort }
        : undefined;
    const starUpdates =
      starred && checked &&
      ((favorite?.effort ?? null) !== (currentEffort ?? null) || (favorite?.speed ?? null) !== (currentSpeed ?? null));
    return (
      <ListRow
        key={m.id || "default"}
        title={m.display_name}
        subtitle={
          refused
            ? "Not available for this agent"
            : [favoriteDetail, multiBackend && m.provider ? backendLabel(m.provider) : null, m.id ? m.description : `${provider?.display_name ?? "The agent"} picks its own default`, m.custom ? "Custom model ID" : null]
                .filter(Boolean)
                .join(" · ") || undefined
        }
        checked={checked}
        disabled={busy || refused}
        onPress={() => chooseModel(m.id, m.default_effort, m.custom)}
        trailing={
          row ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              {checked ? <Icon name="checkmark" size={17} color={colors.accent} /> : null}
              <Tap
                label={starUpdates ? `Update favorite effort for ${m.display_name}` : starred ? `Unstar ${m.display_name}` : `Star ${m.display_name}`}
                selected={starred}
                disabled={busy}
                feedback="none"
                hitSlop={8}
                onPress={() => toggleFavorite(row, kind, instance, starConfig)}
                style={{ width: 36, height: 44, alignItems: "center", justifyContent: "center" }}
              >
                <Icon name={starred ? "star.fill" : "star"} size={19} color={starred ? colors.warning : colors.muted} />
              </Tap>
            </View>
          ) : undefined
        }
      />
    );
  };
  const agentItems: MenuItem[] = providers
    .filter((p) => p.available)
    .map((p) => ({
      title: p.display_name,
      checked: p.kind === kind,
      subtitle: coordinator
        ? coordinatorEditsEnforced(p.kind)
          ? "Can't edit files; delegates edits"
          : `Edits not blocked on ${p.display_name}`
        : undefined,
      onPress: () => void chooseTarget(p),
    }));
  const accounts = provider?.instances ?? [];
  const accountRows = accountMenuRows(accounts, accountSummaries, kind, instance, ran);
  const currentAccount = accountRows.find((row) => row.instance === instance);
  const selectedModelId = selectedModel?.id ?? model ?? "";

  if (open === "permissions")
    return (
      <Sheet top={top}>
        <ErrorBanner error={error} />
        <InsetGroup>
          {permissionChoices(kind, thread?.provider_session_id)
            .filter((m) => (kind === "cursor" && !!thread?.provider_session_id && !thread.provider_session_id.startsWith("cursor-sdk:")) || provider?.supported_permission_modes.includes(m.value))
            .filter((m) => modeOffered(refusals, m.value, mode))
            .map((m) => (
              <ListRow
                key={m.value}
                title={m.label}
                subtitle={isRefusedMode(refusals, m.value) ? "Not available for this agent" : m.detail}
                leading={m.value === "full-access" ? <Icon name="lock.open" size={20} color={colors.warning} /> : m.value === "supervised" ? "lock" : "lock.shield"}
                checked={permissionModeFor(provider, mode) === m.value}
                disabled={busy || locked || isRefusedMode(refusals, m.value)}
                onPress={() => void update({ permission_mode: m.value }).then((saved) => saved && router.back())}
              />
            ))}
        </InsetGroup>
        <SectionFooter inset>
          {permissionLockNote(provider ?? kind) ??
            (thread ? "Applies from the agent's next action in this thread." : "Applies to the next chat you start.")}
        </SectionFooter>
      </Sheet>
    );

  if (open === "usage")
    return (
      <Sheet top={top}>
        <ErrorBanner error={error} />
        <SectionHeader title="Context" inset first />
        <InsetGroup>
          <ListRow
            title={context ? `${Math.round(fraction * 100)}% used` : meter === "unknown" ? "Unknown after compaction" : meter === "cleared" ? "Cleared" : "Not reported yet"}
            subtitle={
              context
                ? `${context.used_tokens.toLocaleString()} of ${context.window_tokens.toLocaleString()} tokens${autoMark ? ` · ${autoMark.label}` : ""}`
                : meter
                  ? "It updates on the next reply."
                  : "The agent reports its context window after its first turn."
            }
          />
          {context && autoMark ? (
            <View style={{ paddingHorizontal: space.lg, paddingBottom: space.md }}>
              <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.line }}>
                <View style={{ width: `${Math.round(fraction * 100)}%`, height: 4, borderRadius: 2, backgroundColor: colors.secondary }} />
                <View style={{ position: "absolute", left: `${autoMark.fraction * 100}%`, top: -2, width: 2, height: 8, borderRadius: 1, backgroundColor: colors.warning }} />
              </View>
            </View>
          ) : null}
          {thread && canCompactThread(thread.provider.kind, !!thread.provider_session_id, commands ?? []) ? (
            <ListRow
              title="Compact conversation"
              subtitle="Summarize earlier turns to free context"
              leading="arrow.down.right.and.arrow.up.left"
              disabled={busy || !idle}
              onPress={() =>
                void act(async () => {
                  await rpc("threads.compact", { thread_id: thread.id });
                  await loadThread(thread.id);
                  showToast("Compacting the conversation");
                })
              }
            />
          ) : null}
        </InsetGroup>
        {usage?.limits?.length ? (
          <>
            <SectionHeader title="Plan limits" inset />
            <InsetGroup>
              {usage.limits.map((l) => (
                <ListRow
                  key={l.name}
                  title={limitLabel(l)}
                  value={`${Math.round(l.used_percent)}%`}
                  subtitle={
                    [
                      l.resets_at ? `Resets ${new Date(l.resets_at * 1000).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}` : l.resets_text ? `Resets ${l.resets_text}` : null,
                      limitPace(l, Date.now())?.label,
                    ]
                      .filter(Boolean)
                      .join(" · ") || undefined
                  }
                />
              ))}
            </InsetGroup>
          </>
        ) : null}
      </Sheet>
    );

  return (
    <Sheet top={top}>
      <ErrorBanner error={error} />
      <InsetGroup>
        <ListRow
          title="Agent"
          leading={<ProviderMark kind={kind} size={22} />}
          value={provider?.display_name ?? providerDisplayName(kind)}
          valueMenu={canSwitchAgent && agentItems.length > 1 ? agentItems : undefined}
          disabled={busy}
        />
        {accounts.length > 1 && (
          <ListRow
            title="Account"
            leading="person.crop.circle"
            value={currentAccount?.title ?? accountLabel(instance, ran)}
            valueMenu={
              canSwitchAgent
                ? accountRows.map((row) => ({
                    title: row.title,
                    subtitle: row.subtitle,
                    checked: row.instance === instance,
                    disabled: row.disabled && row.instance !== instance,
                    onPress: () => void chooseTarget(provider!, row.instance),
                  }))
                : undefined
            }
            disabled={busy}
          />
        )}
        {status.kind === "slider" ? (
          <ListRow
            title="Reasoning effort"
            leading="gauge.with.dots.needle.33percent"
            value={effortWord(effort)}
            valueMenu={efforts.map((e) => ({
              title: effortWord(e),
              checked: (effort ?? "") === e,
              disabled: refusedEfforts.has(e),
              subtitle: refusedEfforts.has(e) ? "Not available for this agent" : undefined,
              onPress: () => void update({ effort: e }),
            }))}
            disabled={busy}
          />
        ) : (
          <ListRow
            title="Reasoning effort"
            leading="sparkles"
            value={status.kind === "fixed" ? effortWord(status.tier) : undefined}
            subtitle={status.kind === "fixed" ? "Fixed tier, the only one offered" : effortStatusLine(status, effortWord) ?? undefined}
            disabled={busy}
          />
        )}
        {traits.map((parameter) => {
          const toggle = parameterSwitch(parameter);
          const value = values[parameter.id] ?? parameter.default;
          const choose = (next: string) => {
            const variant = selectedModel ? changeTrait(selectedModel, model, parameter.id, next) : undefined;
            if (variant) void update({ model: variant.id });
          };
          if (toggle) {
            const reason = traitUnavailableReason(selectedModel!, model, parameter.id, value === toggle.on ? toggle.off : toggle.on);
            return (
              <ListRow
                key={parameter.id}
                title={parameter.label}
                subtitle={reason ?? undefined}
                leading="square.stack.3d.up"
                trailing={
                  <Toggle
                    value={value === toggle.on}
                    disabled={busy || !!reason}
                    accessibilityLabel={parameter.label}
                    onValueChange={(on) => choose(on ? toggle.on : toggle.off)}
                  />
                }
              />
            );
          }
          return (
            <ListRow
              key={parameter.id}
              title={parameter.label}
              leading="square.stack.3d.up"
              value={parameter.values.find((item) => item.value === value)?.label ?? value}
              valueMenu={parameter.values.map((item) => {
                const reason = traitUnavailableReason(selectedModel!, model, parameter.id, item.value);
                return {
                  title: item.label,
                  checked: item.value === value,
                  disabled: !!reason,
                  subtitle: reason ?? undefined,
                  onPress: () => choose(item.value),
                };
              })}
              disabled={busy}
            />
          );
        })}
      </InsetGroup>
      {(thread?.subagent || (thread && !idle)) && (
        <SectionFooter inset>
          {thread.subagent
            ? "A subagent uses its parent's agent and account."
            : "Finish or stop the current turn to switch agents or accounts."}
        </SectionFooter>
      )}
      <SectionHeader title="Model" inset />
      <View style={{ gap: space.sm }}>
        <SearchField
          value={modelQuery}
          onChangeText={setModelQuery}
          placeholder="Search models"
          fill={colors.surface}
          onSubmit={() => customId && !visibleModels.length && chooseModel(customId, null, true)}
        />
        {(favoriteChoices.length > 0 || shownCrossFavorites.length > 0) && !searching ? (
          <>
            <SectionHeader title="Favorites" inset first />
            <InsetGroup>
              {favoriteChoices.map(modelRow)}
              {shownCrossFavorites.map(crossFavoriteRow)}
            </InsetGroup>
            {otherChoices.length > 0 && <InsetGroup>{otherChoices.map(modelRow)}</InsetGroup>}
          </>
        ) : visibleModels.length > 0 || shownCrossFavorites.length > 0 ? (
          <InsetGroup>
            {[...favoriteChoices, ...otherChoices].map(modelRow)}
            {shownCrossFavorites.map(crossFavoriteRow)}
          </InsetGroup>
        ) : null}
        {customId && modelOffered(refusals, customId, model) && (
          <InsetGroup>
            <ListRow
              title={`Use “${customId}”`}
              mono
              subtitle={isRefusedModel(refusals, customId) ? "Not available for this agent" : "Custom model ID"}
              leading="cpu"
              disabled={busy || isRefusedModel(refusals, customId)}
              onPress={() => chooseModel(customId, null, true)}
            />
          </InsetGroup>
        )}
      </View>
      <SectionFooter inset>
        {customId || modelQuery ? "Enter an exact ID to use a model that isn't listed." : "Star a model to keep it at the top. Search, or type an exact model ID."}
      </SectionFooter>
      {coordinator && (
        <SectionFooter inset>
          {idle ? "Changing harnesses keeps this conversation and its agents." : "Finish or stop the current turn before changing the Coordinator’s harness."}
        </SectionFooter>
      )}
    </Sheet>
  );
}

/** The sheet body: a grouped page. */
function Sheet({ children, top }: { children: ReactNode; top?: ReactNode }) {
  const { colors } = useTheme();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      style={{ flex: 1, backgroundColor: colors.grouped }}
      contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space["3xl"] }}
    >
      {top ? <View style={{ marginBottom: space.lg }}>{top}</View> : null}
      {children}
    </ScrollView>
  );
}

/**
 * The composer's send control (ux-thread M4). Empty: a quiet `raised` disc with a
 * muted arrow (it is not a dimmed primary). Ready: `ink` with an `inverse` arrow.
 * Running with nothing typed: Stop; a stop already pending: disabled
 * "Stopping…" with the busy mark in the same disc. The fill cross-fades in 120 ms.
 */
export function SendButton({
  state,
  icon,
  label,
  onPress,
  disabled,
}: {
  state: "empty" | "ready" | "stop" | "stopping";
  icon: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const on = state !== "empty";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      {({ pressed }) => (
        <Animated.View
          style={{
            width: 34,
            height: 34,
            borderRadius: radius.full,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: on ? colors.ink : colors.raised,
            opacity: disabled && on ? 0.6 : 1,
            transform: [{ scale: pressed && !reduced ? 0.94 : 1 }],
            transitionProperty: ["backgroundColor", "transform", "opacity"],
            transitionDuration: DURATION.press,
            transitionTimingFunction: CSS_EASE_OUT,
          }}
        >
          {state === "stopping" ? (
            <Busy color={colors.inverse} accessibilityLabel="Stopping…" />
          ) : (
            <Icon
              name={state === "stop" ? "stop.fill" : icon}
              size={state === "stop" ? 14 : 18}
              color={on ? colors.inverse : colors.muted}
            />
          )}
        </Animated.View>
      )}
    </Pressable>
  );
}

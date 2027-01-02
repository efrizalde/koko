// Pure rules for the compact mobile model picker: permission choices and
// short names, the combined provider/account list, favorites-first ordering,
// favorite recall and trait (Fast / UltraCode) toggles. The sheet component
// draws these; keeping the rules here makes them testable without React Native.
import {
  changeTrait,
  favoriteEffort,
  favoriteForModel,
  favoriteSpeedVariant,
  isFastParameter,
  parameterSwitch,
  traitValues,
  type FavoriteConfig,
  type FavoriteModel,
  type ModelChoice,
} from "../../../../packages/koko-client/src/models.ts";
import { onlyFullAccess } from "../../../../packages/koko-client/src/permissionModes.ts";
import {
  isRefusedMode,
  modeOffered,
  offerableEfforts,
} from "../../../../packages/koko-client/src/pickerRefusals.ts";
import type {
  AccountSummary,
  ModelParameter,
  PermissionMode,
  PickerRefusals,
  ProviderKind,
  ProviderModel,
  ProviderStatus,
} from "../../../../packages/koko-client/src/types.ts";
import { accountLabel } from "../state/accountLabel.ts";
import { accountMenuRows, type AccountMenuRow } from "../state/accountMenu.ts";
import { favoriteRowsInOrder } from "../state/favoriteModelsModel.ts";

/** The four permission modes, with the compact names the picker shows. */
export interface PickerPermissionOption {
  value: PermissionMode;
  short: string;
  detail: string;
  refused: boolean;
}

const PERMISSION_ORDER: PermissionMode[] = [
  "supervised",
  "accept-edits",
  "auto",
  "full-access",
];

const PERMISSION_COPY: Record<PermissionMode, { short: string; detail: string }> = {
  supervised: { short: "Ask first", detail: "Review commands and edits first." },
  "accept-edits": { short: "Allow edits", detail: "Allow edits and ask before commands." },
  auto: { short: "Automatic", detail: "Let the agent decide when to ask." },
  "full-access": { short: "Full access", detail: "Run commands and edit without asking." },
};

const CURSOR_SDK_COPY: Record<"auto" | "full-access", { short: string; detail: string }> = {
  auto: {
    short: "Auto-review",
    detail: "Run in Cursor’s sandbox with automatic review; no approval prompts.",
  },
  "full-access": {
    short: "Full access",
    detail: "Disable Cursor’s sandbox and automatic review.",
  },
};

export function permissionShortLabel(mode: PermissionMode): string {
  return PERMISSION_COPY[mode]?.short ?? mode;
}

/** The short picker label for a mode, honoring Cursor's SDK-only choices. */
export function permissionShortLabelFor(
  kind: string,
  sessionId: string | null | undefined,
  mode: PermissionMode,
): string {
  if (kind === "cursor" && sessionId?.startsWith("cursor-sdk:") && mode in CURSOR_SDK_COPY) {
    return CURSOR_SDK_COPY[mode as "auto" | "full-access"].short;
  }
  return permissionShortLabel(mode);
}

/**
 * The permission rows the picker offers for this agent and mode set. Keeps
 * legacy Cursor sessions on all four modes, Cursor SDK sessions on its two,
 * Antigravity on Full access, and every other agent on its reported modes
 * (an empty report on an older daemon keeps all four). A refused mode stays
 * visible only while it is the current one, marked refused.
 */
export function pickerPermissionOptions({
  kind,
  sessionId,
  supportedModes,
  refusals = {},
  current,
}: {
  kind: string;
  sessionId?: string | null;
  supportedModes?: readonly PermissionMode[] | null;
  refusals?: PickerRefusals;
  current?: PermissionMode | null;
}): PickerPermissionOption[] {
  const legacyCursor = kind === "cursor" && !!sessionId && !sessionId.startsWith("cursor-sdk:");
  const sdkCursor = kind === "cursor" && !!sessionId && sessionId.startsWith("cursor-sdk:");
  let modes: { value: PermissionMode; short: string; detail: string }[];
  if (sdkCursor) {
    modes = (["auto", "full-access"] as const).map((value) => ({
      value,
      ...CURSOR_SDK_COPY[value],
    }));
  } else {
    modes = PERMISSION_ORDER.map((value) => ({ value, ...PERMISSION_COPY[value] }));
  }
  const modesForLock = [...(supportedModes ?? [])];
  if (onlyFullAccess({ kind: kind as ProviderKind, supported_permission_modes: modesForLock })) {
    modes = modes.filter((item) => item.value === "full-access");
  } else if (!legacyCursor && modesForLock.length > 0) {
    modes = modes.filter((item) => modesForLock.includes(item.value));
  }
  return modes
    .filter((item) => modeOffered(refusals, item.value, current ?? null))
    .map((item) => ({ ...item, refused: isRefusedMode(refusals, item.value) }));
}

/** A candidate permission mode after switching to another harness. */
export function permissionAfterSwitch(
  provider: Pick<ProviderStatus, "kind" | "supported_permission_modes">,
  mode: PermissionMode,
): PermissionMode {
  if (onlyFullAccess(provider)) return "full-access";
  const modes = provider.supported_permission_modes ?? [];
  if (!modes.length) return mode;
  return modes.includes(mode) ? mode : modes[0]!;
}

/** The default permission for Reset: the first offered, non-refused mode. */
export function resetPermissionChoice(
  options: readonly PickerPermissionOption[],
  fallback: PermissionMode,
  locked: boolean,
): PermissionMode {
  if (locked) return "full-access";
  return options.find((option) => !option.refused)?.value ?? fallback;
}

// ---- provider and account rows ----

export interface ProviderAccountRow {
  /** `kind:instance`, unique across the combined list. */
  key: string;
  kind: ProviderKind;
  providerName: string;
  instance: string;
  /** The email or account name shown in the chip beside the provider. */
  accountChip?: string;
  subtitle?: string;
  disabled: boolean;
  active: boolean;
}

const isGenericDefault = (row: AccountMenuRow, ran: boolean) =>
  row.instance === "default" && row.title === accountLabel("default", ran);

function providerInstances(provider: Pick<ProviderStatus, "instances">): string[] {
  return provider.instances?.length ? provider.instances : ["default"];
}

/**
 * The account chip shown next to the active provider: the current account's
 * email/name once it says more than a bare default login, or whenever the
 * agent has several accounts to tell apart.
 */
export function providerAccountChip(
  provider: Pick<ProviderStatus, "kind" | "instances"> | undefined,
  accounts: readonly AccountSummary[],
  instance: string,
  ran = false,
): string | undefined {
  if (!provider || provider.kind === "acp") return undefined;
  const instances = providerInstances(provider);
  const rows = accountMenuRows(instances, accounts, provider.kind, instance, ran);
  const current = rows.find((row) => row.instance === instance);
  if (!current) return instance !== "default" ? accountLabel(instance, ran) : undefined;
  if (rows.length > 1 || !isGenericDefault(current, ran)) return current.title;
  return undefined;
}

/**
 * Every available provider with each of its accounts as its own row, like the
 * desktop picker: Codex / alex@example.com, Codex / Work, Claude, …
 * Identities shared by two instances collapse via `accountMenuRows`.
 */
export function combinedProviderRows({
  providers,
  accounts,
  currentKind,
  currentInstance,
  ran = false,
  canSwitch = true,
}: {
  providers: readonly ProviderStatus[];
  accounts: readonly AccountSummary[];
  currentKind: string;
  currentInstance: string;
  ran?: boolean;
  canSwitch?: boolean;
}): ProviderAccountRow[] {
  const rows: ProviderAccountRow[] = [];
  for (const provider of providers) {
    if (!provider.available) continue;
    const isAcp = provider.kind === "acp";
    const rawInstances = isAcp
      ? (provider.instances ?? []).filter((item) => item && item !== "default")
      : providerInstances(provider);
    if (isAcp && rawInstances.length === 0) continue;
    const instances = rawInstances;
    const providerRan = provider.kind === currentKind ? ran : false;
    const accountRows = accountMenuRows(
      instances,
      accounts,
      provider.kind,
      provider.kind === currentKind ? currentInstance : instances[0] ?? "default",
      providerRan,
    );
    const multiple = !isAcp && accountRows.length > 1;
    for (const row of accountRows) {
      const chip = isAcp ? undefined : multiple || !isGenericDefault(row, providerRan) ? row.title : undefined;
      rows.push({
        key: `${provider.kind}:${row.instance}`,
        kind: provider.kind,
        providerName: isAcp ? row.title : provider.display_name,
        instance: row.instance,
        ...(chip ? { accountChip: chip } : {}),
        ...(row.disabled && row.subtitle ? { subtitle: row.subtitle } : {}),
        disabled: row.disabled || !canSwitch,
        active: provider.kind === currentKind && row.instance === currentInstance,
      });
    }
  }
  return rows;
}

/** The next staged target after picking a provider or account row. */
export function switchTargetDraft(
  current: {
    kind: string;
    instance: string;
    model: string;
    effort: string;
    permission: PermissionMode;
  },
  next: Pick<ProviderStatus, "kind" | "supported_permission_modes">,
  nextInstance: string,
): {
  kind: ProviderKind;
  instance: string;
  model: string;
  effort: string;
  permission: PermissionMode;
} {
  const kindChanged = next.kind !== current.kind || (next.kind === "acp" && nextInstance !== current.instance);
  return {
    kind: next.kind,
    instance: nextInstance,
    model: kindChanged ? "" : current.model,
    effort: kindChanged ? "" : current.effort,
    permission: kindChanged ? permissionAfterSwitch(next, current.permission) : current.permission,
  };
}

// ---- models and favorites ----

export const effortWord = (effort: string | null | undefined) =>
  effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : "Default";

/**
 * An exact model ID match leads a search. Otherwise favorites come first in
 * starred order, then the rest in catalog order.
 */
export function orderModelChoices<T extends ModelChoice>(
  choices: readonly T[],
  favorites: readonly FavoriteModel[],
  kind: string,
  instance: string,
  catalogRow: (choice: ModelChoice) => ProviderModel | undefined,
  query = "",
): { exact?: T; favorites: T[]; rest: T[] } {
  const needle = query.trim().toLowerCase();
  const exact = needle
    ? choices.find((choice) => choice.id.toLowerCase() === needle)
    : undefined;
  const rows = choices.flatMap((choice) => {
    const row = catalogRow(choice);
    return row ? [row] : [];
  });
  const starred = favoriteRowsInOrder(rows, favorites, kind, instance).favorites;
  const favoriteChoices: T[] = [];
  for (const row of starred) {
    const choice = choices.find((item) => catalogRow(item) === row);
    if (choice && choice !== exact) favoriteChoices.push(choice);
  }
  return {
    ...(exact ? { exact } : {}),
    favorites: favoriteChoices,
    rest: choices.filter(
      (choice) => !!choice.id && choice !== exact && !favoriteChoices.includes(choice),
    ),
  };
}

/**
 * The selector and effort a favorite restores when its model row is picked.
 * Fast mode comes from the favorite's stored speed via the shared variant
 * matcher; an UltraCode value kept beside it (when the model still offers it)
 * is applied on top. A stale effort both agents no longer offer falls back
 * to the model default instead of being sent.
 */
export function recallFavoriteSelection({
  model,
  id,
  favorite,
  ultraValue,
  refusals = {},
}: {
  model: ProviderModel;
  id: string;
  favorite?: FavoriteModel;
  ultraValue?: string;
  refusals?: PickerRefusals;
}): { model: string; effort: string } {
  const speedVariant = favoriteSpeedVariant(model, id, favorite);
  let selector = speedVariant?.id ?? id;
  const ultra = ultraCodeParameter(model);
  if (ultra && ultraValue) selector = recallTraitValue(model, selector, ultra, ultraValue) ?? selector;
  const variant = selector === (speedVariant?.id ?? id) ? speedVariant : undefined;
  const efforts = (variant?.efforts?.length ? variant.efforts : model.efforts) ?? [];
  const offered = offerableEfforts(efforts, refusals, [selector, variant?.id, model.id, id], null).steps;
  const stored = favoriteEffort(favorite, offered);
  return {
    model: selector,
    effort: stored ?? speedVariant?.default_effort ?? model.default_effort ?? "",
  };
}

/**
 * What a star tap captures for the shared favorite record: its effort and
 * Fast-mode trait value. Unselected rows capture the current effort only
 * when that row offers it; an already-starred row only captures when it is
 * the selected one and its settings changed.
 */
export function favoriteStarState({
  favorite,
  checked,
  currentEffort,
  currentSpeed,
  rowOffered,
}: {
  favorite?: FavoriteModel;
  checked: boolean;
  currentEffort: string | null;
  currentSpeed: string | null | undefined;
  rowOffered: readonly string[];
}): { config?: FavoriteConfig; updates: boolean } {
  const starred = !!favorite;
  const config: FavoriteConfig | undefined = checked
    ? {
        ...(currentEffort ? { effort: currentEffort } : {}),
        ...(currentSpeed ? { speed: currentSpeed } : {}),
      }
    : !starred && currentEffort && rowOffered.includes(currentEffort)
      ? { effort: currentEffort }
      : undefined;
  const updates =
    starred &&
    checked &&
    ((favorite?.effort ?? null) !== (currentEffort ?? null) ||
      (favorite?.speed ?? null) !== (currentSpeed ?? null));
  return { ...(config ? { config } : {}), updates };
}

// ---- traits: Fast and UltraCode ----

const ULTRA_CODE = /^ultra[ _-]?code$/i;

export function isUltraCodeParameter(
  parameter: Pick<ModelParameter, "id" | "label" | "values">,
): boolean {
  return (
    (ULTRA_CODE.test(parameter.id) || ULTRA_CODE.test(parameter.label)) &&
    !!parameterSwitch(parameter)
  );
}

export function fastModeParameter(
  model: Pick<ProviderModel, "parameters"> | undefined,
): ModelParameter | undefined {
  return model?.parameters?.find(isFastParameter);
}

export function ultraCodeParameter(
  model: Pick<ProviderModel, "parameters"> | undefined,
): ModelParameter | undefined {
  return model?.parameters?.find(isUltraCodeParameter);
}

export function traitEnabled(
  model: Pick<ProviderModel, "id" | "variants" | "parameters"> | undefined,
  selector: string | null | undefined,
  parameter: ModelParameter | undefined,
): boolean {
  if (!model || !parameter) return false;
  const toggle = parameterSwitch(parameter);
  if (!toggle) return false;
  return traitValues(model, selector)[parameter.id] === toggle.on;
}

export function nextTraitSelector(
  model: Pick<ProviderModel, "id" | "variants" | "parameters"> | undefined,
  selector: string | null | undefined,
  parameter: ModelParameter | undefined,
  on: boolean,
): string | undefined {
  if (!model || !parameter) return undefined;
  const toggle = parameterSwitch(parameter);
  if (!toggle) return undefined;
  return changeTrait(model, selector, parameter.id, on ? toggle.on : toggle.off)?.id;
}

/** Set a stored trait value (favorite recall) when the model still offers it. */
export function recallTraitValue(
  model: Pick<ProviderModel, "id" | "variants" | "parameters">,
  selector: string | null | undefined,
  parameter: ModelParameter | undefined,
  value: string,
): string | undefined {
  if (!parameter || !parameter.values.some((item) => item.value === value)) return undefined;
  return changeTrait(model, selector, parameter.id, value)?.id;
}

/**
 * Reset the model's reasoning: Default effort and both Fast and UltraCode
 * switched off, keeping every other trait the model supports.
 */
export function resetModelReasoning(
  model: Pick<ProviderModel, "id" | "variants" | "parameters"> | undefined,
  selector: string | null | undefined,
): { model: string; effort: "" } {
  let next = selector ?? "";
  if (model) {
    for (const parameter of [fastModeParameter(model), ultraCodeParameter(model)]) {
      if (!parameter) continue;
      const toggle = parameterSwitch(parameter);
      if (!toggle) continue;
      if (traitValues(model, next)[parameter.id] === toggle.off) continue;
      const variant = changeTrait(model, next, parameter.id, toggle.off);
      if (variant) next = variant.id;
    }
  }
  return { model: next, effort: "" };
}

// ---- picker-only favorite traits (UltraCode) ----

/** Stored per favorite key: the UltraCode trait value the star captured. */
export type PickerFavoriteTraits = Record<string, string>;

/** A stable key for one favorite's extra trait value. */
export function pickerFavoriteKey(kind: string, instance: string, id: string): string {
  return JSON.stringify([kind, instance || "default", id]);
}

/**
 * Parse the picker's extra favorite traits tolerantly: unreadable text or a
 * wrong shape yields an empty map, and only non-empty string values survive.
 */
export function parsePickerFavoriteTraits(raw: string | null | undefined): PickerFavoriteTraits {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const source = "traits" in parsed ? parsed.traits : parsed;
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const out: PickerFavoriteTraits = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && value) out[key] = value;
  }
  return out;
}

export function serializePickerFavoriteTraits(traits: PickerFavoriteTraits): string {
  return JSON.stringify({ version: 1, traits });
}

/**
 * Merge a late load without dropping stars toggled while it was in flight.
 * A trait cleared in that window stays cleared: the stored copy must not
 * resurrect it, or un-starring before the load lands would quietly keep the
 * UltraCode value for the next star. A key set again after clearing is in
 * `current` and wins over its own removal.
 */
export function mergePickerFavoriteTraits(
  stored: PickerFavoriteTraits,
  current: PickerFavoriteTraits,
  removed: ReadonlySet<string> = new Set(),
): PickerFavoriteTraits {
  const merged = { ...stored, ...current };
  for (const key of removed) if (!(key in current)) delete merged[key];
  return merged;
}

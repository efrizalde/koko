import assert from "node:assert/strict";
import test from "node:test";
import { favoriteForModel, modelChoices } from "../../../packages/koko-client/src/models.ts";
import {
  combinedProviderRows,
  favoriteStarState,
  fastModeParameter,
  mergePickerFavoriteTraits,
  nextTraitSelector,
  orderModelChoices,
  parsePickerFavoriteTraits,
  permissionAfterSwitch,
  permissionShortLabelFor,
  pickerFavoriteKey,
  pickerPermissionOptions,
  providerAccountChip,
  recallFavoriteSelection,
  resetModelReasoning,
  resetPermissionChoice,
  serializePickerFavoriteTraits,
  switchTargetDraft,
  traitEnabled,
  ultraCodeParameter,
} from "../src/features/modelPickerModel.ts";

test("permission choices use short picker names and respect harness modes", () => {
  const defaults = pickerPermissionOptions({
    kind: "claude-code",
    supportedModes: ["supervised", "accept-edits", "auto", "full-access"],
  });
  assert.deepEqual(
    defaults.map((option) => [option.value, option.short]),
    [
      ["supervised", "Ask first"],
      ["accept-edits", "Allow edits"],
      ["auto", "Automatic"],
      ["full-access", "Full access"],
    ],
  );
  assert.equal(defaults[0].detail, "Review commands and edits first.");
  // Reported modes filter the list; an empty report keeps the four modes.
  assert.deepEqual(
    pickerPermissionOptions({ kind: "codex", supportedModes: ["auto", "full-access"] }).map((o) => o.value),
    ["auto", "full-access"],
  );
  assert.equal(pickerPermissionOptions({ kind: "codex", supportedModes: [] }).length, 4);
  // A locked harness only offers Full access.
  assert.deepEqual(
    pickerPermissionOptions({ kind: "antigravity", supportedModes: [] }).map((o) => o.value),
    ["full-access"],
  );
  // Cursor's legacy session keeps all modes; its SDK session only offers its two.
  assert.deepEqual(
    pickerPermissionOptions({
      kind: "cursor",
      sessionId: "cursor-legacy",
      supportedModes: ["auto", "full-access"],
    }).map((o) => o.value),
    ["supervised", "accept-edits", "auto", "full-access"],
  );
  const sdk = pickerPermissionOptions({
    kind: "cursor",
    sessionId: "cursor-sdk:abc",
    supportedModes: ["auto", "full-access"],
  });
  assert.deepEqual(
    sdk.map((option) => [option.value, option.short]),
    [
      ["auto", "Auto-review"],
      ["full-access", "Full access"],
    ],
  );
  assert.match(sdk[0].detail, /sandbox/);
  assert.equal(permissionShortLabelFor("cursor", "cursor-sdk:abc", "auto"), "Auto-review");
  assert.equal(permissionShortLabelFor("claude-code", null, "supervised"), "Ask first");
});

test("a refused permission stays only while current and is marked refused", () => {
  const refusals = { modes: ["supervised"] };
  const current = pickerPermissionOptions({
    kind: "claude-code",
    supportedModes: ["supervised", "auto"],
    refusals,
    current: "supervised",
  });
  assert.deepEqual(
    current.map((option) => [option.value, option.refused]),
    [
      ["supervised", true],
      ["auto", false],
    ],
  );
  const elsewhere = pickerPermissionOptions({
    kind: "claude-code",
    supportedModes: ["supervised", "auto"],
    refusals,
    current: "auto",
  });
  assert.deepEqual(elsewhere.map((option) => option.value), ["auto"]);
});

test("reset picks the first offered permission and never unlocks a locked harness", () => {
  const options = pickerPermissionOptions({ kind: "codex", supportedModes: ["auto", "full-access"] });
  assert.equal(resetPermissionChoice(options, "full-access", false), "auto");
  assert.equal(resetPermissionChoice(options, "full-access", true), "full-access");
});

const account = (kind, instance, patch = {}) => ({
  provider: { kind, instance },
  name: instance,
  status: "signed_in",
  is_default: instance === "default",
  projects: [],
  managed: true,
  can_sign_out: true,
  ...patch,
});

const provider = (kind, displayName, patch = {}) => ({
  kind,
  display_name: displayName,
  available: true,
  supported_permission_modes: ["supervised", "accept-edits", "auto", "full-access"],
  supports_fork: true,
  supports_model_switch: true,
  models: [],
  instances: ["default"],
  ...patch,
});

test("combined provider rows pair each provider with its accounts and chips", () => {
  const accounts = [
    account("claude-code", "default", { identity: { email: "alex@example.com", plan: "Max" } }),
    account("claude-code", "work", { name: "Work" }),
    account("codex", "work", { name: "Work", status: "signed_out" }),
  ];
  const providers = [
    provider("claude-code", "Claude Code", { instances: ["default", "work"] }),
    provider("codex", "Codex", { instances: ["default", "work"] }),
    provider("pi", "Pi"),
    provider("missing", "Missing", { available: false }),
  ];
  const rows = combinedProviderRows({
    providers,
    accounts,
    currentKind: "claude-code",
    currentInstance: "work",
    ran: true,
  });
  assert.deepEqual(
    rows.map((row) => [row.kind, row.instance, row.accountChip, row.active, row.disabled]),
    [
      ["claude-code", "default", "alex@example.com", false, false],
      ["claude-code", "work", "Work", true, false],
      ["codex", "default", "Default", false, false],
      ["codex", "work", "Work", false, true],
      ["pi", "default", undefined, false, false],
    ],
  );
  assert.match(rows.find((row) => row.kind === "codex" && row.instance === "work").subtitle, /Signed out/);
  // A single generic default login has no chip; an email/name or another instance does.
  assert.equal(providerAccountChip(providers[0], accounts, "default", true), "alex@example.com");
  assert.equal(providerAccountChip(providers[0], accounts, "work", true), "Work");
  assert.equal(providerAccountChip(providers[2], accounts, "default", true), undefined);
  assert.equal(providerAccountChip({ ...providers[2], instances: ["work"] }, accounts, "work", false), "Work");
  // Switching agents or accounts is blocked while a turn runs.
  assert.equal(
    combinedProviderRows({
      providers,
      accounts,
      currentKind: "claude-code",
      currentInstance: "work",
      canSwitch: false,
    }).every((row) => row.disabled),
    true,
  );
});

test("switching target keeps model/effort for an account and resets them for a new agent", () => {
  const current = {
    kind: "claude-code",
    instance: "default",
    model: "opus:fast",
    effort: "high",
    permission: "full-access",
  };
  const sameAgent = switchTargetDraft(current, provider("claude-code", "Claude Code"), "work");
  assert.deepEqual(sameAgent, { ...current, instance: "work" });
  const otherAgent = switchTargetDraft(
    current,
    provider("codex", "Codex", { supported_permission_modes: ["supervised", "auto"] }),
    "default",
  );
  assert.deepEqual(otherAgent, {
    kind: "codex",
    instance: "default",
    model: "",
    effort: "",
    permission: "supervised",
  });
  assert.equal(permissionAfterSwitch(provider("antigravity", "Antigravity", { supported_permission_modes: [] }), "auto"), "full-access");
  assert.equal(permissionAfterSwitch(provider("codex", "Codex", { supported_permission_modes: [] }), "auto"), "auto");
  // Switching between two ACP agents resets model and effort because they are distinct harnesses.
  const acpCurrent = { kind: "acp", instance: "copilot", model: "gpt-4.1", effort: "high", permission: "supervised" };
  assert.deepEqual(
    switchTargetDraft(acpCurrent, provider("acp", "ACP agents", { supported_permission_modes: ["supervised"] }), "goose"),
    { kind: "acp", instance: "goose", model: "", effort: "", permission: "supervised" },
  );
  const acpRows = combinedProviderRows({
    providers: [provider("acp", "ACP agents", { instances: ["default", "copilot", "goose"] })],
    accounts: [
      account("acp", "copilot", { name: "GitHub Copilot", status: "unknown" }),
      account("acp", "goose", { name: "Goose", status: "unknown" }),
    ],
    currentKind: "acp",
    currentInstance: "copilot",
  });
  assert.deepEqual(
    acpRows.map((row) => [row.kind, row.instance, row.providerName, row.accountChip, row.active]),
    [
      ["acp", "copilot", "GitHub Copilot", undefined, true],
      ["acp", "goose", "Goose", undefined, false],
    ],
  );
  assert.equal(providerAccountChip(provider("acp", "ACP agents", { instances: ["copilot"] }), [], "copilot"), undefined);
});

const opus = {
  id: "opus",
  display_name: "Opus",
  efforts: ["low", "high", "max"],
  default_effort: "high",
  parameters: [
    {
      id: "fast",
      label: "Fast mode",
      default: "off",
      values: [
        { value: "off", label: "Standard" },
        { value: "on", label: "Fast" },
      ],
    },
  ],
  variants: [
    { id: "opus", params: { fast: "off" }, efforts: ["low", "high", "max"], default_effort: "high" },
    { id: "opus:fast", params: { fast: "on" }, efforts: ["low", "high", "max"], default_effort: "high" },
  ],
};
const sonnet = { id: "sonnet", display_name: "Sonnet", efforts: ["low", "high"], default_effort: "low" };
const catalog = [sonnet, opus];
const byId = new Map(catalog.map((model) => [model.id, model]));
const catalogRow = (choice) => byId.get(choice.id);

test("starred models come first in starred order without a synthetic default row", () => {
  const choices = modelChoices(catalog, "", "").models;
  const favorites = [
    { kind: "claude-code", id: "sonnet" },
    { kind: "claude-code", id: "opus" },
  ];
  const ordered = orderModelChoices(choices, favorites, "claude-code", "default", catalogRow);
  assert.deepEqual(ordered.favorites.map((choice) => choice.id), ["sonnet", "opus"]);
  assert.deepEqual(ordered.rest.map((choice) => choice.id), []);
  const reversed = orderModelChoices(choices, [...favorites].reverse(), "claude-code", "default", catalogRow);
  assert.deepEqual(reversed.favorites.map((choice) => choice.id), ["opus", "sonnet"]);
  // Another account's stars do not reorder this account.
  const otherAccount = orderModelChoices(choices, favorites, "claude-code", "work", catalogRow);
  assert.deepEqual(otherAccount.favorites, []);
  assert.deepEqual(otherAccount.rest.map(c => c.id), catalog.map(c => c.id));
});

test("exact model ID search leads a starred partial match, partial search keeps favorites first", () => {
  const exactCatalog = [
    { id: "model-a", display_name: "Model A" },
    { id: "model-a-mini", display_name: "Model A Mini" },
    { id: "model-b", display_name: "Model B" },
  ];
  const exactById = new Map(exactCatalog.map((model) => [model.id, model]));
  const exactRow = (choice) => exactById.get(choice.id);
  const favorites = [{ kind: "claude-code", id: "model-a-mini" }];

  const exactSearch = orderModelChoices(
    modelChoices(exactCatalog, "", "model-a").models,
    favorites,
    "claude-code",
    "default",
    exactRow,
    "model-a",
  );
  assert.equal(exactSearch.exact?.id, "model-a");
  assert.deepEqual(exactSearch.favorites.map((choice) => choice.id), ["model-a-mini"]);
  assert.deepEqual(exactSearch.rest, []);

  const partialSearch = orderModelChoices(
    modelChoices(exactCatalog, "", "model").models,
    favorites,
    "claude-code",
    "default",
    exactRow,
    "model",
  );
  assert.equal(partialSearch.exact, undefined);
  assert.deepEqual(partialSearch.favorites.map((choice) => choice.id), ["model-a-mini"]);
  assert.deepEqual(partialSearch.rest.map((choice) => choice.id), ["model-a", "model-b"]);
});

test("picking a favorite recalls its effort and Fast mode; stale or refused effort falls back", () => {
  const favorites = [
    { kind: "claude-code", id: "opus", effort: "max", speed: "on" },
  ];
  const favorite = favoriteForModel(favorites, "claude-code", opus, "default");
  const recalled = recallFavoriteSelection({ model: opus, id: "opus", favorite });
  assert.equal(recalled.model, "opus:fast");
  assert.equal(recalled.effort, "max");
  const stale = recallFavoriteSelection({
    model: opus,
    id: "opus",
    favorite: { kind: "claude-code", id: "opus", effort: "ultra", speed: "on" },
  });
  assert.equal(stale.model, "opus:fast");
  assert.equal(stale.effort, "high");
  const refused = recallFavoriteSelection({
    model: opus,
    id: "opus",
    favorite,
    refusals: { efforts: [{ model: "opus:fast", effort: "max" }] },
  });
  assert.equal(refused.effort, "high");
});

const claude = {
  id: "claude-opus-5",
  display_name: "Opus 5",
  efforts: ["low", "high"],
  default_effort: "high",
  parameters: [
    {
      id: "fast",
      label: "Fast mode",
      default: "off",
      values: [
        { value: "off", label: "Standard" },
        { value: "on", label: "Fast" },
      ],
    },
    {
      id: "ultracode",
      label: "UltraCode",
      default: "false",
      values: [
        { value: "false", label: "Off" },
        { value: "true", label: "On" },
      ],
    },
  ],
  variants: [
    { id: "claude-opus-5", params: { fast: "off", ultracode: "false" } },
    { id: "claude-opus-5:fast", params: { fast: "on", ultracode: "false" } },
    { id: "claude-opus-5[ultracode]", params: { fast: "off", ultracode: "true" } },
    { id: "claude-opus-5:fast[ultracode]", params: { fast: "on", ultracode: "true" } },
  ],
};

test("a favorite can recall a stored UltraCode value alongside effort and Fast", () => {
  const favorite = { kind: "claude-code", id: "claude-opus-5", effort: "low", speed: "on" };
  const recalled = recallFavoriteSelection({
    model: claude,
    id: claude.id,
    favorite,
    ultraValue: "true",
  });
  assert.equal(recalled.model, "claude-opus-5:fast[ultracode]");
  assert.equal(recalled.effort, "low");
  // A stored value the model no longer offers is ignored.
  const stale = recallFavoriteSelection({
    model: claude,
    id: claude.id,
    favorite,
    ultraValue: "maybe",
  });
  assert.equal(stale.model, "claude-opus-5:fast");
});

test("a star captures effort and Fast, and detects when the selected favorite changed", () => {
  const fresh = favoriteStarState({
    checked: true,
    currentEffort: "high",
    currentSpeed: "on",
    rowOffered: ["low", "high"],
  });
  assert.deepEqual(fresh.config, { effort: "high", speed: "on" });
  assert.equal(fresh.updates, false);
  const unselected = favoriteStarState({
    checked: false,
    currentEffort: "high",
    currentSpeed: "on",
    rowOffered: ["low", "high"],
  });
  assert.deepEqual(unselected.config, { effort: "high" });
  const unoffered = favoriteStarState({
    checked: false,
    currentEffort: "max",
    currentSpeed: "on",
    rowOffered: ["low", "high"],
  });
  assert.equal(unoffered.config, undefined);
  const changed = favoriteStarState({
    favorite: { kind: "claude-code", id: "opus", effort: "low", speed: "on" },
    checked: true,
    currentEffort: "high",
    currentSpeed: "on",
    rowOffered: ["low", "high"],
  });
  assert.equal(changed.updates, true);
  const same = favoriteStarState({
    favorite: { kind: "claude-code", id: "opus", effort: "high", speed: "on" },
    checked: true,
    currentEffort: "high",
    currentSpeed: "on",
    rowOffered: ["low", "high"],
  });
  assert.equal(same.updates, false);
});

test("Fast and UltraCode are found, toggled within the catalog, and reset together", () => {
  assert.equal(fastModeParameter(claude).id, "fast");
  assert.equal(ultraCodeParameter(claude).id, "ultracode");
  assert.equal(ultraCodeParameter({ parameters: [{ id: "ultra_code", label: "UltraCode", values: [{ value: "on", label: "On" }, { value: "off", label: "Off" }] }] }).id, "ultra_code");
  assert.equal(ultraCodeParameter(opus), undefined);
  assert.equal(traitEnabled(claude, "claude-opus-5:fast[ultracode]", ultraCodeParameter(claude)), true);
  assert.equal(nextTraitSelector(claude, "claude-opus-5", fastModeParameter(claude), true), "claude-opus-5:fast");
  assert.equal(
    nextTraitSelector(claude, "claude-opus-5:fast", ultraCodeParameter(claude), true),
    "claude-opus-5:fast[ultracode]",
  );
  assert.equal(
    nextTraitSelector(opus, "opus", fastModeParameter(opus), true),
    "opus:fast",
  );
  // Unsupported toggles cannot be switched on.
  assert.equal(nextTraitSelector(opus, "opus", ultraCodeParameter(opus), true), undefined);
  // Reset turns both off and restores Default effort.
  assert.deepEqual(resetModelReasoning(claude, "claude-opus-5:fast[ultracode]"), {
    model: "claude-opus-5",
    effort: "",
  });
  assert.deepEqual(resetModelReasoning(opus, "opus:fast"), { model: "opus", effort: "" });
  assert.deepEqual(resetModelReasoning(opus, "opus"), { model: "opus", effort: "" });
});

test("resetting reasoning keeps another trait the model still supports", () => {
  const context = {
    id: "m",
    display_name: "M",
    parameters: [
      ...claude.parameters,
      {
        id: "context",
        label: "Context",
        default: "300k",
        values: [
          { value: "300k", label: "300k" },
          { value: "1m", label: "1M" },
        ],
      },
    ],
    variants: [
      { id: "m", params: { fast: "off", ultracode: "false", context: "300k" } },
      { id: "m[1m]", params: { fast: "off", ultracode: "false", context: "1m" } },
      { id: "m[1m]:fast", params: { fast: "on", ultracode: "false", context: "1m" } },
      { id: "m[1m][ultra]", params: { fast: "off", ultracode: "true", context: "1m" } },
      { id: "m[1m]:fast[ultra]", params: { fast: "on", ultracode: "true", context: "1m" } },
    ],
  };
  assert.deepEqual(resetModelReasoning(context, "m[1m]:fast[ultra]"), {
    model: "m[1m]",
    effort: "",
  });
});

test("picker favorite traits round-trip tolerantly and normalize the default instance", () => {
  const key = pickerFavoriteKey("claude-code", "work", "claude-opus-5");
  assert.equal(pickerFavoriteKey("claude-code", "", "claude-opus-5"), pickerFavoriteKey("claude-code", "default", "claude-opus-5"));
  assert.deepEqual(parsePickerFavoriteTraits(serializePickerFavoriteTraits({ [key]: "true" })), { [key]: "true" });
  assert.deepEqual(parsePickerFavoriteTraits(null), {});
  assert.deepEqual(parsePickerFavoriteTraits("not json"), {});
  assert.deepEqual(parsePickerFavoriteTraits("42"), {});
  assert.deepEqual(parsePickerFavoriteTraits('{"version":1,"traits":{"a":"on","b":5,"c":""}}'), { a: "on" });
  assert.deepEqual(parsePickerFavoriteTraits('{"a":"on"}'), { a: "on" });
});

test("a favorite trait cleared before the stored copy loads stays cleared", () => {
  const stored = { a: "true", b: "true" };
  // Un-starred while loading: the stored value must not come back, and the
  // other stored trait survives the merge.
  assert.deepEqual(mergePickerFavoriteTraits(stored, {}, new Set(["a"])), { b: "true" });
  // Set again after clearing: the new value wins over its own removal.
  assert.deepEqual(
    mergePickerFavoriteTraits(stored, { a: "on" }, new Set(["a"])),
    { a: "on", b: "true" },
  );
  // No removal recorded: toggles made in flight still merge over the store.
  assert.deepEqual(mergePickerFavoriteTraits(stored, { c: "true" }), {
    a: "true",
    b: "true",
    c: "true",
  });
});

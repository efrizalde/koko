import assert from "node:assert/strict";
import test from "node:test";
import {
  favoriteRowsInOrder,
  mergeLoadedFavorites,
  parseFavoriteModels,
  serializeFavoriteModels,
} from "../src/state/favoriteModelsModel.ts";
import {
  isFavoriteModel,
  toggleFavoriteModel,
} from "../../../packages/koko-client/src/models.ts";

test("favorites round-trip through the versioned envelope, keeping starred order", () => {
  const favorites = [
    { kind: "claude-code", id: "opus" },
    { kind: "codex", id: "gpt-5.5", instance: "work" },
    { kind: "claude-code", id: "sonnet" },
  ];
  assert.deepEqual(parseFavoriteModels(serializeFavoriteModels(favorites)), favorites);
});

test("a favorite's stored effort and speed round-trip; legacy favorites load unchanged", () => {
  const favorites = [
    { kind: "claude-code", id: "opus", effort: "high", speed: "true" },
    { kind: "codex", id: "gpt-5.5" },
  ];
  assert.deepEqual(parseFavoriteModels(serializeFavoriteModels(favorites)), favorites);
  // A broken stored effort drops alone, never the favorite.
  const raw = JSON.stringify({
    version: 1,
    favorites: [{ kind: "claude-code", id: "opus", effort: 7, speed: "" }],
  });
  assert.deepEqual(parseFavoriteModels(raw), [{ kind: "claude-code", id: "opus" }]);
});

test("unreadable stored data drops bad entries instead of losing the list", () => {
  assert.deepEqual(parseFavoriteModels(null), []);
  assert.deepEqual(parseFavoriteModels("not json"), []);
  assert.deepEqual(parseFavoriteModels('{"version":1}'), []);
  assert.deepEqual(parseFavoriteModels("42"), []);
  const mixed = JSON.stringify({
    version: 1,
    favorites: [
      { kind: "claude-code", id: "opus" },
      { kind: "claude-code" },
      { id: "sonnet" },
      { kind: "", id: "haiku" },
      { kind: "codex", id: "gpt-5.5", instance: 7 },
      "opus",
      null,
      { kind: "codex", id: "gpt-5.5", instance: "work" },
    ],
  });
  assert.deepEqual(parseFavoriteModels(mixed), [
    { kind: "claude-code", id: "opus" },
    { kind: "codex", id: "gpt-5.5", instance: "work" },
  ]);
});

test("a bare array still reads, duplicates keep their first place, and a stored default instance normalizes away", () => {
  const raw = JSON.stringify([
    { kind: "claude-code", id: "opus", instance: "default" },
    { kind: "codex", id: "gpt-5.5" },
    { kind: "claude-code", id: "opus" },
    { kind: "codex", id: "gpt-5.5", instance: "work" },
    { kind: "codex", id: "gpt-5.5", instance: "work" },
  ]);
  assert.deepEqual(parseFavoriteModels(raw), [
    { kind: "claude-code", id: "opus" },
    { kind: "codex", id: "gpt-5.5" },
    { kind: "codex", id: "gpt-5.5", instance: "work" },
  ]);
});

const catalog = [
  { id: "sonnet", display_name: "Sonnet" },
  {
    id: "opus-fast",
    display_name: "Opus",
    resolved_id: "claude-opus-5-5",
    variants: [
      { id: "opus-fast", params: { fast: "true" } },
      { id: "opus-plain", params: { fast: "false" } },
    ],
  },
  { id: "haiku", display_name: "Haiku" },
];

test("a favorite saved under a variant id stars the folded row, and unstarring drops it", () => {
  const legacy = [{ kind: "cursor", id: "opus-plain" }];
  assert.equal(isFavoriteModel(legacy, "cursor", catalog[1]), true);
  const { favorites } = favoriteRowsInOrder(catalog, legacy, "cursor");
  assert.deepEqual(favorites.map((row) => row.id), ["opus-fast"]);
  assert.deepEqual(toggleFavoriteModel(legacy, "cursor", catalog[1]), []);
});

test("favorites come first in starred order; the rest keeps catalog order", () => {
  const favorites = [
    { kind: "claude-code", id: "haiku" },
    { kind: "claude-code", id: "opus-fast" },
    { kind: "claude-code", id: "opus-plain" },
    { kind: "codex", id: "sonnet" },
    { kind: "claude-code", id: "sonnet", instance: "work" },
  ];
  const ordered = favoriteRowsInOrder(catalog, favorites, "claude-code");
  // Starred order wins over catalog order, both Opus variants fold to one
  // row, and another harness's or account's stars stay out.
  assert.deepEqual(ordered.favorites.map((row) => row.id), ["haiku", "opus-fast"]);
  assert.deepEqual(ordered.rest.map((row) => row.id), ["sonnet"]);
  const work = favoriteRowsInOrder(catalog, favorites, "claude-code", "work");
  assert.deepEqual(work.favorites.map((row) => row.id), ["sonnet"]);
});

test("a favorite for a model the catalog no longer lists is kept but shows no row", () => {
  const favorites = [{ kind: "claude-code", id: "gone" }, { kind: "claude-code", id: "haiku" }];
  const ordered = favoriteRowsInOrder(catalog, favorites, "claude-code");
  assert.deepEqual(ordered.favorites.map((row) => row.id), ["haiku"]);
  assert.deepEqual(ordered.rest.map((row) => row.id), ["sonnet", "opus-fast"]);
});

test("a toggle made while the saved list loads merges instead of replacing it", () => {
  const stored = [{ kind: "claude-code", id: "opus" }];
  const current = [{ kind: "claude-code", id: "haiku" }, { kind: "claude-code", id: "opus" }];
  assert.deepEqual(mergeLoadedFavorites(stored, current), [
    { kind: "claude-code", id: "opus" },
    { kind: "claude-code", id: "haiku" },
  ]);
});

const { favoriteEntries, removeFavoriteModel, searchFavoriteEntries } = await import("../src/state/favoriteModelsModel.ts");

test("favorites from other agents and accounts resolve, unavailable ones stay listed", () => {
  const agents = [
    { kind: "claude-code", display_name: "Claude Code", available: true, instances: ["default", "work"], models: [{ id: "opus", display_name: "Opus" }] },
    { kind: "codex", display_name: "Codex", available: false, unavailable_reason: "Codex is not installed", instances: ["default"], models: [{ id: "gpt-5.5", display_name: "GPT-5.5" }] },
  ];
  const favorites = [
    { kind: "claude-code", id: "opus", instance: "work", effort: "high" },
    { kind: "codex", id: "gpt-5.5" },
    { kind: "claude-code", id: "gone-model" },
    { kind: "claude-code", id: "opus", instance: "deleted-account" },
    { kind: "other-agent", id: "mystery" },
  ];
  const entries = favoriteEntries(favorites, agents);
  assert.deepEqual(entries.map((e) => [e.favorite.id, e.available]), [
    ["opus", true],
    ["gpt-5.5", false],
    ["gone-model", false],
    ["opus", false],
    ["mystery", false],
  ]);
  assert.equal(entries[0].row.display_name, "Opus");
  assert.equal(entries[0].agent.display_name, "Claude Code");
  assert.match(entries[1].unavailableReason, /not installed/);
  assert.match(entries[2].unavailableReason, /no longer listed/);
  assert.match(entries[3].unavailableReason, /Account/);
  assert.match(entries[4].unavailableReason, /not on this computer/);
  // Unstarring works for any agent's favorite and leaves the rest in order.
  assert.deepEqual(removeFavoriteModel(favorites, favorites[1]).map((f) => f.id), ["opus", "gone-model", "opus", "mystery"]);
  assert.deepEqual(removeFavoriteModel(favorites, favorites[0]).length, 4);
});

test("a blank unavailable reason still keeps a favorite unchoosable", () => {
  const entries = favoriteEntries(
    [{ kind: "codex", id: "gpt-5.5" }, { kind: "claude-code", id: "opus" }],
    [
      { kind: "codex", display_name: "Codex", available: false, unavailable_reason: "", instances: ["default"], models: [{ id: "gpt-5.5", display_name: "GPT-5.5" }] },
      { kind: "claude-code", display_name: "Claude Code", available: false, unavailable_reason: "  ", instances: ["default"], models: [{ id: "opus", display_name: "Opus" }] },
    ],
  );
  assert.deepEqual(entries.map((e) => [e.available, e.unavailableReason]), [
    [false, "Agent unavailable"],
    [false, "Agent unavailable"],
  ]);
});

test("cross-agent favorite search folds accents and capital I", () => {
  const entries = favoriteEntries(
    [
      { kind: "codex", id: "cafe-model" },
      { kind: "other-agent", id: "city-model" },
      { kind: "codex", id: "plain" },
    ],
    [
      { kind: "codex", display_name: "Codex", available: true, instances: ["default"], models: [
        { id: "cafe-model", display_name: "Café Model" },
        { id: "plain", display_name: "Plain" },
      ] },
      { kind: "other-agent", display_name: "İstanbul Agent", available: true, instances: ["default"], models: [
        { id: "city-model", display_name: "City" },
      ] },
    ],
  );
  const ids = (query) => searchFavoriteEntries(entries, query).map((e) => e.favorite.id);
  assert.deepEqual(ids("cafe"), ["cafe-model"]);
  assert.deepEqual(ids("istanbul"), ["city-model"], "capital I folds the same in the agent name");
  assert.deepEqual(ids(""), ["cafe-model", "city-model", "plain"]);
  assert.deepEqual(ids("missing"), []);
});

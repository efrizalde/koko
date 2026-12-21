import assert from "node:assert/strict";
import test from "node:test";
import { filterIntegrations } from "../src/features/settings/integrationsModel.ts";

const item = (id, name, kind = "plugin", description = null) => ({
  id, name, kind, description, scope: null, installed: false, enabled: false,
  status: "available", actions: [], connect_url: null, can_login: false,
});
const items = [
  item("cafe", "Café Tools"),
  item("city", "İstanbul Sync", "connector"),
  item("plain", "Plain", "plugin", "Istanbul notes"),
];

test("integrations search folds accents and capital I", () => {
  const ids = (category, query) => filterIntegrations(items, category, query).map((i) => i.id);
  assert.deepEqual(ids("plugin", "cafe"), ["cafe"]);
  assert.deepEqual(ids("connector", "istanbul"), ["city"], "dotted capital I folds to plain i");
  assert.deepEqual(ids("plugin", "istanbul"), ["plain"], "capital I in a description folds too");
  assert.deepEqual(ids("plugin", ""), ["cafe", "plain"]);
  assert.deepEqual(ids("connector", "cafe"), [], "the category still scopes the list");
});

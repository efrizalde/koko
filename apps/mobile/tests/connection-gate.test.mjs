import assert from "node:assert/strict";
import test from "node:test";
import { blocksNavigation, requiresConnection } from "../src/state/connectionGate.ts";

test("pairing, reconnect, navigation and local preferences remain usable offline", () => {
  for (const name of ["index", "menu", "settings", "app-updates", "machines", "machine/[id]",
    "machine-rename", "network-check", "connect", "pair", "scan-pairing"]) {
    assert.equal(requiresConnection(name), false, name);
  }
  for (const category of ["appearance", "replies", "bottombar", "computers", "updates"]) {
    assert.equal(requiresConnection("settings-detail", { category }), false, category);
  }
});

test("all server tabs, deep links and computer settings require a live machine", () => {
  for (const name of ["new-thread", "thread/[id]", "projects", "project-picker", "activity", "library",
    "todo", "tasks", "notes", "pulls", "schedules", "sessions", "integrations", "future-route"]) {
    assert.equal(requiresConnection(name), true, name);
  }
  for (const category of ["usage", "agents", "accounts", "general", "system", "computer",
    "access", "delegation", undefined, ["appearance"]]) {
    assert.equal(requiresConnection("settings-detail", { category }), true);
  }
});

test("offline dock resets, pushes and replacements stop before changing the stack", () => {
  const usage = { index: 1, routes: [{ name: "index" }, { name: "settings-detail", params: { category: "usage" } }] };
  for (const action of ["RESET", "NAVIGATE", "PUSH", "REPLACE", "POP_TO"]) {
    assert.equal(blocksNavigation(action, usage, () => false), true);
    assert.equal(blocksNavigation(action, usage, () => true), false);
    assert.equal(blocksNavigation(action, { ...usage, index: 0 }, () => false), false);
  }
  for (const action of ["GO_BACK", "POP", "POP_TO_TOP", "SET_PARAMS"]) {
    assert.equal(blocksNavigation(action, usage, () => false), false);
  }
});

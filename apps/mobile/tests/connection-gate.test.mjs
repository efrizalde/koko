import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync } from "node:fs";
import { blocksNavigation, hasMachineAccess, requiresConnection } from "../src/state/connectionGate.ts";

test("pairing, reconnect, navigation and local preferences remain usable offline", () => {
  for (const name of ["index", "menu", "settings", "app-updates", "machines", "machine/[id]", "remote-control",
    "connect", "pair", "scan-pairing"]) {
    assert.equal(requiresConnection(name), false, name);
  }
  for (const category of ["appearance", "replies", "bottombar", "computers", "updates"]) {
    assert.equal(requiresConnection("settings-detail", { category }), false, category);
  }
});

test("all server tabs, deep links and computer settings require a live machine", () => {
  for (const name of ["new-thread", "thread/[id]", "projects", "project-picker", "activity", "library",
    "todo", "tasks", "notes", "pulls", "schedules", "sessions", "integrations", "machine-rename", "network-check", "future-route"]) {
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
  for (const action of ["SET_PARAMS", "REPLACE_PARAMS"]) {
    assert.equal(blocksNavigation(action, usage, () => false), true);
    assert.equal(blocksNavigation(action, { index: 0, routes: [{ name: "thread/[id]" }] }, () => false), false);
  }
  for (const action of ["GO_BACK", "POP", "POP_TO_TOP"]) {
    assert.equal(blocksNavigation(action, usage, () => false), false);
  }
});

test("first launch, unpairing and cached connections cannot authorize a composer", () => {
  assert.equal(hasMachineAccess(false, "saved", true), false);
  assert.equal(hasMachineAccess(true, null, false), false);
  assert.equal(hasMachineAccess(true, null, true), false);
  assert.equal(hasMachineAccess(true, "saved", false), false);
  assert.equal(hasMachineAccess(true, "saved", true), true);
});

test("every Expo page outside the offline allowlist requires a live machine", () => {
  const local = new Set(["index", "menu", "settings", "machines", "machine/[id]", "remote-control", "app-updates",
    "connect", "pair", "scan-pairing", "dev-kit", "dev-sheet"]);
  const pages = readdirSync(new URL("../app/", import.meta.url), { recursive: true })
    .filter(file => file.endsWith(".tsx") && file !== "_layout.tsx")
    .map(file => file.replaceAll("\\", "/").slice(0, -4));
  assert.ok(pages.includes("new-thread") && pages.includes("thread/[id]"));
  for (const name of pages) assert.equal(requiresConnection(name), !local.has(name), name);
});

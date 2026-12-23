// The model picker reads account names and sign-in state from the machine the
// chat runs on, not the machine Settings shows. Account ids are per machine,
// so a borrowed list can mislabel a row or disable the wrong account.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { accountMenuRows } from "../src/state/accountMenu.ts";
import { createMachineAccountsCache } from "../src/state/machineAccounts.ts";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const account = (instance, patch = {}) => ({
  provider: { kind: "claude-code", instance },
  name: instance,
  status: "signed_in",
  is_default: false,
  projects: [],
  managed: true,
  can_sign_out: true,
  ...patch,
});

test("each machine keeps its own list, plain labels until it answers", () => {
  const cache = createMachineAccountsCache();
  assert.deepEqual(cache.list("pc"), []);
  const token = cache.begin("pc");
  assert.equal(
    cache.answer("pc", token, [account("work", { identity: { email: "pc@example.com" } })]),
    true,
  );
  assert.equal(cache.list("pc")[0].identity.email, "pc@example.com");
  // The Settings machine answering says nothing about the chat's machine.
  assert.deepEqual(cache.list("mac"), []);
});

test("signed-out state comes from the chat's machine, not the same id elsewhere", () => {
  const cache = createMachineAccountsCache();
  cache.answer("mac", cache.begin("mac"), [account("work", { status: "signed_out" })]);
  cache.answer("pc", cache.begin("pc"), [account("work")]);
  const onPc = accountMenuRows(["work"], cache.list("pc"), "claude-code", "work");
  const onMac = accountMenuRows(["work"], cache.list("mac"), "claude-code", "work");
  assert.equal(onPc[0].disabled, false);
  assert.equal(onMac[0].disabled, true);
});

test("a machine that cannot list accounts keeps plain labels, no borrowed rows", () => {
  const cache = createMachineAccountsCache();
  cache.answer("mac", cache.begin("mac"), [account("work", { status: "signed_out" })]);
  assert.equal(cache.fail("pc", cache.begin("pc")), false);
  const rows = accountMenuRows(["work"], cache.list("pc"), "claude-code", "work");
  assert.equal(rows[0].title, "Work");
  assert.equal(rows[0].disabled, false);
});

test("a late answer from an away machine does not override the fresh one", () => {
  const cache = createMachineAccountsCache();
  const away = cache.begin("pc");
  const fresh = cache.begin("pc");
  assert.equal(cache.answer("pc", fresh, [account("work", { name: "Fresh" })]), true);
  assert.equal(cache.answer("pc", away, [account("work", { name: "Stale" })]), false);
  assert.equal(cache.list("pc")[0].name, "Fresh");
});

test("forget and clear drop cached lists and stale answers", () => {
  const cache = createMachineAccountsCache();
  const token = cache.begin("pc");
  cache.answer("pc", token, [account("work")]);
  cache.forget("pc");
  assert.deepEqual(cache.list("pc"), []);
  assert.equal(cache.answer("pc", token, [account("work")]), false);
  cache.answer("mac", cache.begin("mac"), [account("work")]);
  cache.clear();
  assert.deepEqual(cache.list("mac"), []);
});

test("the picker reads its composer's machine, Settings keeps its own pick", () => {
  const picker = source("src/features/ModelPickerSheet.tsx");
  assert.match(picker, /useMachineAccounts\(machine\)/);
  assert.match(picker, /useComposerMachine\(thread\)/);
  assert.doesNotMatch(picker, /useAccounts|loadAccounts/);
  assert.match(source("src/features/settings/Accounts.tsx"), /useAccounts\(\)/);
  assert.match(source("src/state/accounts.ts"), /settingsClient\(\) \?\? client/);
});

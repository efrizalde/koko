import test from "node:test";
import assert from "node:assert/strict";
import { accountEligibility, balancedChoice } from "../src/machineBalance.ts";
import { machineChoices, resolveTarget } from "../src/machineTarget.ts";

const machines = [
  { machineId: "mac", name: "Mac", status: "online", isLocal: true },
  { machineId: "studio", name: "Studio", status: "online", isLocal: false },
  { machineId: "laptop", name: "Laptop", status: "online", isLocal: false, oftenOffline: true },
  { machineId: "vps", name: "vps", status: "offline", isLocal: false },
];
const instance = (machineId, id) => ({ machineId, project: { id }, offline: false });
const project = { key: "root:abc", instances: [instance("mac", "p1"), instance("studio", "p2"), instance("laptop", "p3"), instance("vps", "p4")] };
const choices = machineChoices({ machines, project });
const on = (weights = {}) => ({ prefs: { enabled: true, weights } });

test("rows name an often-offline machine", () => {
  const rows = machineChoices({ machines, project });
  assert.equal(rows.find((row) => row.machineId === "laptop").detail, "Online · often offline");
  assert.equal(rows.find((row) => row.machineId === "laptop").oftenOffline, true);
  assert.equal(rows.find((row) => row.machineId === "mac").oftenOffline, undefined);
});

test("balancing spreads by load: the idle machine wins over the busy local one", () => {
  const pick = balancedChoice(choices, { ...on(), load: new Map([["mac", 3], ["studio", 0]]) });
  assert.equal(pick.machineId, "studio");
  assert.match(pick.reason, /^Auto: Studio — idle$/);
  const busy = balancedChoice(choices, { ...on(), load: new Map([["mac", 2], ["studio", 1]]) });
  assert.equal(busy.machineId, "studio");
  assert.match(busy.reason, /fewest running threads \(1\)/);
});

test("the reason names the tiebreak that actually separated the pick", () => {
  const local = balancedChoice(choices, on());
  assert.equal(local.machineId, "mac");
  assert.match(local.reason, /the machine you are at$/);
  const lastRan = balancedChoice(choices, { ...on(), lastUsed: "studio" });
  assert.equal(lastRan.machineId, "studio");
  assert.match(lastRan.reason, /where this project last ran$/);
  const remoteMachines = machines.slice(0, 2).map((machine) => ({ ...machine, isLocal: false }));
  const remoteChoices = machineChoices({ machines: remoteMachines, project });
  const first = balancedChoice(remoteChoices, on());
  assert.equal(first.machineId, "mac");
  assert.match(first.reason, /first in the list$/);
});

test("an often-offline machine is picked only when nothing else can take the thread", () => {
  // Laptop is idle and the steady machines are busy: a steady machine still wins, by load.
  const pick = balancedChoice(choices, { ...on(), load: new Map([["mac", 5], ["studio", 4], ["laptop", 0]]) });
  assert.equal(pick.machineId, "studio");
  // With the steady machines unable to run the model, the often-offline one (online now) beats the away one.
  const fallback = balancedChoice(choices, {
    ...on(),
    eligibility: new Map([["mac", "no"], ["studio", "no"], ["laptop", "yes"], ["vps", "yes"]]),
  });
  assert.equal(fallback.machineId, "laptop");
});

test("weights decide inside a tier, and Manual only is never picked automatically", () => {
  const preferred = balancedChoice(choices, { ...on({ studio: "prefer" }), load: new Map([["mac", 0], ["studio", 9]]) });
  assert.equal(preferred.machineId, "studio");
  assert.match(preferred.reason, /marked Prefer/);
  const manualOnly = balancedChoice(choices, { ...on({ mac: "manual", studio: "manual" }), load: new Map([["laptop", 0]]) });
  assert.equal(manualOnly.machineId, "laptop", "manual-only machines are skipped, so the often-offline one is next");
  assert.equal(balancedChoice(choices, on({ mac: "manual", studio: "manual", laptop: "manual", vps: "manual" })), undefined);
});

test("a machine that cannot run the chosen model is never picked; unknown ranks below known", () => {
  const pick = balancedChoice(choices, { ...on(), eligibility: new Map([["mac", "no"], ["studio", "yes"]]) });
  assert.equal(pick.machineId, "studio");
  const unknown = balancedChoice(choices, { ...on(), eligibility: new Map([["studio", "yes"]]), load: new Map([["mac", 0], ["studio", 7]]) });
  assert.equal(unknown.machineId, "studio", "known-good beats idle-but-unread");
  assert.match(unknown.reason, /has an account for this model/);
});

test("away machines are the last resort, and balancing off picks nothing", () => {
  const pick = balancedChoice(choices, { ...on(), eligibility: new Map([["mac", "no"], ["studio", "no"], ["laptop", "no"], ["vps", "yes"]]) });
  assert.equal(pick.machineId, "vps");
  assert.match(pick.reason, /only machine/);
  const awayPair = balancedChoice(choices, { ...on(), eligibility: new Map([["mac", "no"], ["studio", "no"], ["laptop", "yes"], ["vps", "yes"]]) });
  assert.equal(awayPair.machineId, "laptop", "online often-offline beats away");
  assert.match(awayPair.reason, /online now/);
  assert.equal(balancedChoice(choices, { prefs: { enabled: false, weights: {} } }), undefined);
  const solo = machineChoices({ machines: [machines[0]], project: { key: "k", instances: [instance("mac", "p1")] } });
  assert.equal(balancedChoice(solo, on()).machineId, "mac", "one machine balances to itself");
});

test("a manual pick always wins over balancing; clearing it rebalances", () => {
  const balance = { ...on(), load: new Map([["mac", 3], ["studio", 0]]) };
  const manual = resolveTarget(choices, { manual: "mac", remembered: "studio", balance });
  assert.equal(manual.choice.machineId, "mac");
  assert.equal(manual.auto, false);
  const auto = resolveTarget(choices, { manual: null, remembered: "mac", balance });
  assert.equal(auto.choice.machineId, "studio");
  assert.equal(auto.auto, true);
  assert.match(auto.reason, /^Auto: Studio/);
  const off = resolveTarget(choices, { manual: null, remembered: "studio", balance: { prefs: { enabled: false, weights: {} } } });
  assert.equal(off.choice.machineId, "studio", "balancing off keeps the remembered default");
  assert.equal(off.auto, false);
});

const provider = (kind, models = []) => ({ kind, available: true, models, instances: ["default"] });
const account = (kind, status = "signed_in") => ({ provider: { kind, instance: "default" }, status });

test("eligibility needs an available harness, the model, and a signed-in account", () => {
  const base = { loaded: true, providers: [provider("claude", [{ id: "opus" }])], accounts: [account("claude")], kind: "claude", model: "opus" };
  assert.equal(accountEligibility(base), "yes");
  assert.equal(accountEligibility({ ...base, model: "haiku" }), "no", "the harness does not offer the model");
  assert.equal(accountEligibility({ ...base, accounts: [account("claude", "signed_out")] }), "no");
  assert.equal(accountEligibility({ ...base, providers: [{ ...provider("claude"), available: false }] }), "no");
  assert.equal(accountEligibility({ ...base, loaded: false }), "unknown", "lists not read yet");
  assert.equal(accountEligibility({ ...base, providers: [provider("claude", [])], model: "anything" }), "yes", "an empty catalog offers what it runs");
  assert.equal(accountEligibility({ loaded: true, providers: [provider("codex")], accounts: [account("codex")] }), "yes", "no model chosen: any usable harness");
  assert.equal(accountEligibility({ loaded: true, providers: [], accounts: [] }), "no");
});

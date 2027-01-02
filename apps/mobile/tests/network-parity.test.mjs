import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const { NETWORK_PARITY_MIN_VERSION, gateDisabled, parityFooter, parityOn, versionOf } = await import("../src/machines/gate.ts");
const { cancelOutboxText, deviceSubtitle, groupDevices, outboxEntries, reachText, specRows, osLabel } = await import("../src/machines/settingsModel.ts");
const { FORK_COPY, MACHINE_ROW_COPY, machineMenuRows, missingDetail, offersMachineMoves, threadMachineLine, threadMachineModel, threadMachineWord, withPaired } = await import(
  "../src/state/threadMachineModel.ts"
);

// ---- the gate ----

test("the gate opens at 0.21.0 and above, dev builds and prereleases included", () => {
  assert.equal(NETWORK_PARITY_MIN_VERSION, "0.21.0");
  assert.equal(parityOn("0.21.0", false), true);
  assert.equal(parityOn("0.21.0-dev.3", false), true);
  assert.equal(parityOn("1.0.0", false), true);
  assert.equal(parityOn("0.20.6", false), false);
  assert.equal(parityOn("0.9.9", false), false);
  assert.equal(parityOn(undefined, false), false);
  assert.equal(parityOn(null, false), false);
});

test("the gate reads a version, a daemon info or a connection", () => {
  assert.equal(versionOf({ info: { version: "0.21.1" } }), "0.21.1");
  assert.equal(versionOf({ version: "0.20.0" }), "0.20.0");
  assert.equal(parityOn({ info: { version: "0.21.1" } }, false), true);
  assert.equal(parityOn({ info: { version: "0.20.1" } }, false), false);
  assert.equal(parityOn({ info: null }, false), false);
});

test("the dev override is read in development builds only", () => {
  const before = process.env.EXPO_PUBLIC_KOKO_PARITY_GATE;
  process.env.EXPO_PUBLIC_KOKO_PARITY_GATE = "off";
  try {
    // No __DEV__ here (a shipped build): the variable is ignored.
    assert.equal(gateDisabled(), false);
    assert.equal(parityOn("0.20.0"), false);
    globalThis.__DEV__ = true;
    assert.equal(gateDisabled(), true);
    assert.equal(parityOn("0.20.0"), true);
    process.env.EXPO_PUBLIC_KOKO_PARITY_GATE = "on";
    assert.equal(gateDisabled(), false);
  } finally {
    delete globalThis.__DEV__;
    if (before === undefined) delete process.env.EXPO_PUBLIC_KOKO_PARITY_GATE;
    else process.env.EXPO_PUBLIC_KOKO_PARITY_GATE = before;
  }
});

test("the footer names the first member that is too old, or nothing", () => {
  assert.equal(parityFooter(["satyamas", "instabox"]), "Update Koko on satyamas to 0.21 to manage more of your network here.");
  assert.equal(parityFooter([]), null);
  // A blank first name must not hide the footer or read as a gap in it.
  assert.equal(parityFooter(["", "instabox"]), "Update Koko on instabox to 0.21 to manage more of your network here.");
  assert.equal(parityFooter(["   ", " instabox "]), "Update Koko on instabox to 0.21 to manage more of your network here.");
  assert.equal(parityFooter(["", "  "]), "Update Koko on the older machine to 0.21 to manage more of your network here.");
});

// ---- the outbox ----

const item = (id, state, extra = {}) => ({ id, operation_id: id, target: "sat", kind: "fork", payload: null, state, attempts: 0, created_at: "2026-11-01T10:00:00Z", expires_at: "2026-11-02T10:00:00Z", updated_at: "2026-11-01T10:00:00Z", ...extra });
const names = new Map([["sat", "satyamas"], ["mac", "Mac Studio"]]);

test("the outbox merges every machine's items, newest first, once each, without history", () => {
  const rows = outboxEntries(
    [
      { holder: "mac", items: [item("a", "queued"), item("b", "delivered"), item("c", "failed", { kind: "thread_create", last_error: "No agent is signed in", created_at: "2026-11-01T12:00:00Z" })] },
      { holder: "sat", items: [item("a", "queued"), item("d", "cancelled"), item("e", "sending", { kind: "move", created_at: "2026-11-01T11:00:00Z" })] },
    ],
    names,
  );
  assert.deepEqual(rows.map((row) => row.id), ["c", "e", "a"]);
  assert.equal(rows[0].title, "New thread");
  assert.equal(rows[0].detail, "Failed: No agent is signed in");
  assert.equal(rows[0].holder, "mac");
  assert.deepEqual([rows[0].canRetry, rows[0].canCancel], [true, true]);
  assert.equal(rows[1].title, "Move of a thread");
  assert.deepEqual([rows[1].canRetry, rows[1].canCancel], [false, false]);
  assert.equal(rows[2].detail, "Waiting for satyamas");
  assert.equal(rows[2].title, "Fork of a thread");
});

test("a failure without a reason still says which machine", () => {
  const [row] = outboxEntries([{ holder: "mac", items: [item("x", "failed")] }], names);
  assert.equal(row.detail, "Failed: satyamas did not answer");
});

test("cancelling asks with the kind and the machine", () => {
  assert.deepEqual(cancelOutboxText({ title: "Fork of a thread", targetName: "satyamas" }), { title: "Cancel this fork of a thread?", message: "It will not be sent to satyamas." });
  assert.equal(cancelOutboxText({ title: "New thread", targetName: "x" }).title, "Cancel this new thread?");
});

// ---- paired devices ----

const token = (id, label, last, extra = {}) => ({ id, label, scopes: [], created_at: "2026-10-01T00:00:00Z", last_used_at: last, revoked: false, ...extra });

test("paired devices are grouped by device across machines and say where they reach", () => {
  const groups = groupDevices([
    { machineId: "mac", machineName: "Mac Studio", writes: true, token: token("1", "iPad", "2026-10-30T00:00:00Z") },
    { machineId: "sat", machineName: "satyamas", writes: false, token: token("2", "iPad", "2026-11-01T00:00:00Z") },
    { machineId: "mac", machineName: "Mac Studio", writes: true, token: token("3", "Phone", null) },
    { machineId: "mac", machineName: "Mac Studio", writes: true, token: token("4", "Old laptop", "2026-09-01T00:00:00Z", { revoked: true }) },
    { machineId: "mac", machineName: "Mac Studio", writes: true, token: token("5", "bootstrap", "2026-11-02T00:00:00Z") },
  ]);
  // A revoked device stays listed (so it can be restored or deleted), marked revoked.
  // The bootstrap token is the host itself and is never listed as a device.
  assert.deepEqual(groups.map((group) => group.label), ["iPad", "Old laptop", "Phone"]);
  assert.deepEqual(groups[0].machines, ["Mac Studio", "satyamas"]);
  assert.equal(groups[0].tokens.length, 2);
  assert.equal(groups[0].lastUsedAt, "2026-11-01T00:00:00Z");
  assert.equal(groups[0].revoked, false);
  assert.match(deviceSubtitle(groups[0]), /^On Mac Studio and satyamas · Last used /);
  assert.equal(groups[1].revoked, true);
  // One read-only machine hides the group actions, so a change never lands on only some machines.
  assert.equal(groups[0].writes, false);
  assert.equal(groups[1].writes, true);
  assert.equal(groups[2].writes, true);
  assert.match(deviceSubtitle(groups[1]), /^Revoked · On Mac Studio · Last used /);
  assert.equal(deviceSubtitle(groups[2]), "On Mac Studio · Not used yet");
});

test("the reach sentence reads naturally for one, two and three machines", () => {
  assert.equal(reachText(["A"]), "On A");
  assert.equal(reachText(["A", "B"]), "On A and B");
  assert.equal(reachText(["A", "B", "C"]), "On A, B and C");
});

// ---- a machine's page ----

test("specs show only what the machine answered", () => {
  assert.deepEqual(specRows("darwin", { cpu: "Apple M1", cores: "8 cores", memory: "16 GB", gpus: [] }), [
    { label: "System", value: "macOS" },
    { label: "Processor", value: "Apple M1 · 8 cores" },
    { label: "Memory", value: "16 GB" },
  ]);
  assert.deepEqual(specRows(undefined, { cpu: null, cores: null, memory: null, gpus: [] }), []);
  assert.deepEqual(specRows("linux", { cpu: null, cores: "4 cores", memory: null, gpus: ["RTX 3060", "Radeon"] }).map((row) => row.value), ["Linux", "4 cores", "RTX 3060, Radeon"]);
  assert.equal(osLabel("BeOS"), "BeOS");
});

// ---- fork and continue targets ----

const proj = (id, extra = {}) => ({ id, name: "koko", path: `/w/${id}`, kind: "repo", ...extra });
const instance = (machineId, id) => ({ machineId, project: proj(id) });
const logical = (instances) => ({ key: "root:abc", name: "koko", spaceId: null, instances, primary: instances[0], colorSeed: "abc" });
const machine = (machineId, name, status = "online") => ({ machineId, name, status });

test("targets: machines with the project are choices, the rest say no checkout, offline ones wait", () => {
  const model = threadMachineModel({
    machines: [machine("mac", "Mac Studio"), machine("sat", "satyamas"), machine("kdi", "os-kdi", "offline"), machine("vps", "vps")],
    projects: [logical([instance("mac", "p-mac"), instance("sat", "p-sat"), instance("kdi", "p-kdi")])],
    threadMachine: "mac",
    projectId: "p-mac",
    gate: () => true,
  });
  assert.ok(model);
  assert.deepEqual(model.targets.map((t) => [t.machineName, t.missing, t.projectId, t.online]), [
    ["satyamas", false, "p-sat", true],
    ["os-kdi", false, "p-kdi", false],
    ["vps", true, "", true],
  ]);
  assert.equal(model.targets[0].detail, "Online");
  assert.match(model.targets[1].detail, /Offline/);
  assert.equal(model.targets[2].detail, "No checkout · Set up project");
  assert.deepEqual(model.targets.map((t) => t.canSetUp), [false, false, true]);
  assert.deepEqual(model.provisionFrom, { machineId: "mac", projectId: "p-mac" });
  assert.equal(offersMachineMoves(model, 4), true);
});

test("targets: the gate hides a machine that is too old and a paused one is left out", () => {
  const model = threadMachineModel({
    machines: [machine("mac", "Mac Studio"), machine("sat", "satyamas"), machine("old", "old"), machine("off", "paused", "paused")],
    projects: [logical([instance("mac", "p-mac"), instance("sat", "p-sat"), instance("old", "p-old")])],
    threadMachine: "mac",
    projectId: "p-mac",
    gate: (id) => id !== "old",
  });
  assert.deepEqual(model.targets.map((t) => t.machineId), ["sat"]);
});

test("targets: a free chat has no model, and a lone machine offers nothing", () => {
  const base = { machines: [machine("mac", "Mac")], projects: [], threadMachine: "mac", gate: () => true };
  assert.equal(threadMachineModel({ ...base, projectId: undefined }), null);
  assert.equal(threadMachineModel({ ...base, projectId: "p" }), null);
  assert.equal(offersMachineMoves(null, 2), false);
  assert.equal(offersMachineMoves({ targets: [] }, 2), false);
  assert.equal(offersMachineMoves({ targets: [{}] }, 1), false);
});

test("the sender of a project is another online machine when the thread's own is the only copy offline", () => {
  const model = threadMachineModel({
    machines: [machine("mac", "Mac"), machine("sat", "satyamas"), machine("vps", "vps")],
    projects: [logical([instance("mac", "p-mac"), instance("sat", "p-sat")])],
    threadMachine: "sat",
    projectId: "p-sat",
    gate: () => true,
  });
  assert.equal(model.provisionFrom.machineId, "sat");
  assert.deepEqual(model.targets.map((t) => [t.machineId, t.missing]), [["mac", false], ["vps", true]]);
});

test("the header says where the thread runs only with two machines, and flags an away one", () => {
  assert.equal(threadMachineLine(1, { name: "Mac", status: "online" }), "");
  assert.equal(threadMachineLine(2, undefined), "");
  assert.equal(threadMachineLine(2, { name: "satyamas", status: "online" }), "on satyamas");
  assert.equal(threadMachineLine(3, { name: "satyamas", status: "relaying" }), "on satyamas");
  assert.equal(threadMachineLine(2, { name: "satyamas", status: "offline" }), "on satyamas · offline");
});

test("the sheet keeps the spec's words", () => {
  assert.equal(FORK_COPY.forkAction, "Fork thread");
  assert.equal(FORK_COPY.moveAction, "Continue there");
});

// ---- one row per machine (user feedback on #184) ----

test("a machine without the project is one row: set up when it can be, otherwise the reason", () => {
  assert.equal(missingDetail(true, true), "No checkout · Set up project");
  assert.equal(missingDetail(true, false), "No checkout");
  assert.equal(missingDetail(false, true), "No checkout · Offline");
  assert.equal(withPaired("Online", true), "Online · Paired with this phone");
  assert.equal(withPaired("", true), MACHINE_ROW_COPY.paired);
  assert.equal(withPaired("Online", false), "Online");

  const choice = (machineId, name, state, extra = {}) => ({ machineId, name, state, isLocal: false, selectable: state !== "no-checkout", detail: state === "online" ? "Online" : "", ...extra });
  const choices = [
    choice("mac", "Treshnandas-Macbook", "online", { isLocal: true, projectId: "p" }),
    choice("box", "instabox-anjay", "no-checkout"),
    choice("sat", "SatyaMas", "no-checkout"),
    choice("srv", "srv1544252", "no-checkout"),
  ];
  const rows = machineMenuRows({ choices, chosen: "mac", online: (id) => id !== "srv", canSetUp: (id) => id !== "sat" });
  assert.equal(rows.length, 4, "no extra Set up rows");
  assert.deepEqual(
    rows.map((row) => [row.title, row.subtitle, row.action, row.disabled, row.checked]),
    [
      ["Treshnandas-Macbook", "Online · Paired with this phone", "pick", false, true],
      ["instabox-anjay", "No checkout · Set up project", "setup", false, false],
      ["SatyaMas", "No checkout", "none", true, false],
      ["srv1544252", "No checkout · Offline", "none", true, false],
    ],
  );
  assert.ok(rows.every((row) => !/ on |this phone is here/.test(row.subtitle) && !row.title.includes("(")), "no machine name repeated, no aside in the title");
});

test("with balancing on, an Auto row leads and names the pick; a manual pick unchecks it", () => {
  const choice = (machineId, name, extra = {}) => ({ machineId, name, state: "online", isLocal: false, selectable: true, detail: "Online", ...extra });
  const choices = [choice("mac", "Mac", { isLocal: true }), choice("studio", "Studio"), choice("lap", "Laptop", { detail: "Online · often offline", oftenOffline: true })];
  const balance = { auto: true, reason: "Auto: Studio — idle", weightWord: (id) => (id === "studio" ? "Prefer" : undefined) };
  const rows = machineMenuRows({ choices, chosen: "studio", online: () => true, canSetUp: () => false, balance });
  assert.deepEqual(
    rows.map((row) => [row.title, row.subtitle, row.action, row.checked]),
    [
      ["Auto", "Auto: Studio — idle", "auto", true],
      ["Mac", "Online · Paired with this phone", "pick", false],
      ["Studio", "Online · Prefer", "pick", false],
      ["Laptop", "Online · often offline", "pick", false],
    ],
  );
  const manual = machineMenuRows({ choices, chosen: "mac", online: () => true, canSetUp: () => false, balance: { ...balance, auto: false, reason: undefined } });
  assert.equal(manual[0].checked, false);
  assert.equal(manual[0].subtitle, "Balance new threads across machines");
  assert.equal(manual.find((row) => row.action === "pick" && row.machineId === "mac").checked, true, "the manual pick is the checked row");
});

test("the fork sheet's missing rows lead into setup only when the sender can send the project", () => {
  const model = threadMachineModel({
    machines: [machine("mac", "Mac Studio"), machine("vps", "vps"), machine("old", "old-box")],
    projects: [logical([instance("mac", "p-mac")])],
    threadMachine: "mac",
    projectId: "p-mac",
    gate: () => true,
  });
  assert.deepEqual(model.targets.map((t) => [t.machineName, t.canSetUp, t.detail]), [
    ["old-box", true, "No checkout · Set up project"],
    ["vps", true, "No checkout · Set up project"],
  ]);
  const noSender = threadMachineModel({
    machines: [machine("mac", "Mac Studio"), machine("vps", "vps")],
    projects: [logical([instance("mac", "p-mac")])],
    threadMachine: "mac",
    projectId: "p-mac",
    gate: (id) => id !== "mac",
  });
  assert.deepEqual(
    noSender.targets.map((t) => [t.machineName, t.canSetUp, t.detail]),
    [["vps", false, "No checkout"]],
    "a sender below the gate cannot set the project up: the row says why and does nothing",
  );
});

test("a thread row names another machine in words, and nothing for the paired one or a one-machine list", () => {
  assert.equal(threadMachineWord({ showGlyph: true, name: "SatyaMas" }), "SatyaMas");
  assert.equal(threadMachineWord({ showGlyph: true, name: "Treshnandas-Macbook.local" }), "Treshnandas-Macbook");
  assert.equal(threadMachineWord({ showGlyph: true, name: "studio.tail1234.ts.net" }), "studio");
  assert.equal(threadMachineWord({ showGlyph: false, name: "Mac" }), "", "the paired machine, or a list with one machine");
  assert.equal(threadMachineWord(undefined), "");
  const long = "a-machine-whose-host-name-goes-on-and-on-and-on";
  assert.equal(threadMachineWord({ showGlyph: true, name: long }), long, "kept whole; the row's one-line subtitle truncates it");
});

test("saved computers that share a name are told apart by their address; others keep just the name", async () => {
  const { machineAddress, sameNameAddresses } = await import("../src/machines/labels.ts");
  const at = (url) => [{ kind: "direct_advertised", url }];
  const machines = [
    { id: "a", name: "Treshnandas-Macbook.local", routes: at("http://192.168.110.199:4291") },
    { id: "b", name: "treshnandas-macbook.local", routes: at("http://192.168.110.199:4292") },
    { id: "c", name: "Treshnandas-Macbook.local", routes: [] },
    { id: "d", name: "SatyaMas", routes: at("http://100.64.0.2:4173") },
  ];
  const addresses = sameNameAddresses(machines);
  assert.equal(addresses.get("a"), "192.168.110.199:4291");
  assert.equal(addresses.get("b"), "192.168.110.199:4292", "names compare without case");
  assert.equal(addresses.has("c"), false, "no route, nothing to show");
  assert.equal(addresses.has("d"), false, "a unique name needs no address");
  assert.equal(machineAddress([{ kind: "relay", url: "http://m/relay/x" }]), "", "a relay is not the machine's address");
});

test("an offline machine never shows the transport's own words", async () => {
  const { machineStatusLine } = await import("../src/machines/labels.ts");
  assert.equal(machineStatusLine({ status: "offline", error: "Unable to connect to SatyaMas: Network request failed" }), "Offline");
  assert.equal(machineStatusLine({ status: "offline", error: "SatyaMas is not answering" }), "Offline · SatyaMas is not answering");
});

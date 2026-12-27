import assert from "node:assert/strict";
import test from "node:test";
import {
  copyButtonLabel,
  copyHereRequest,
  copyRequest,
  copyTargets,
  defaultSource,
  filterCounts,
  harnessesOf,
  machineSummaries,
  missingRequests,
  normalizeSkillsView,
  readersText,
  skillRows,
  skillsElsewhere,
  viewMachine,
  sourceHomes,
} from "../src/skillSync.ts";

const machines = [
  { id: "mac", name: "mac", is_self: true, state: "reported" },
  { id: "kdi", name: "os-kdi", is_self: false, state: "reported" },
  { id: "win", name: "satyamas", is_self: false, state: "reported" },
  { id: "vps", name: "vps", is_self: false, state: "offline" },
];
const copy = (home, hash, extra = {}) => ({ home, path: `/x/${home}`, hash, size: 10, files: 1, ...extra });
const view = {
  machines,
  skills: [
    { name: "better-ui", description: "Polish.", machines: [{ machine_id: "mac", copies: [copy("claude", "h1")] }, { machine_id: "kdi", copies: [copy("claude", "h1")] }, { machine_id: "win", copies: [copy("agents", "h1")] }], versions: ["h1"], differs: false },
    { name: "review", machines: [{ machine_id: "mac", copies: [copy("agents", "r1"), copy("claude", "r1", { linked_to: "agents", is_link: true })] }, { machine_id: "kdi", copies: [copy("claude", "r2")] }, { machine_id: "win", copies: [copy("agents", "r1")] }], versions: ["r1", "r2"], differs: true },
    { name: "deploy", machines: [{ machine_id: "kdi", copies: [copy("codex", "d1")] }], versions: ["d1"], differs: false, pending: [{ machine_id: "win", outbox_id: "o", from: "mac" }] },
  ],
};

test("a row says where a skill differs, where it is missing and what still waits, and an offline machine never counts", () => {
  const rows = skillRows(view);
  assert.deepEqual(rows.map((row) => [row.name, row.status, row.statusText]), [
    ["better-ui", "in_sync", "On all 3 machines"],
    ["review", "different", "Different on os-kdi"],
    ["deploy", "missing", "Not on mac · Waiting for satyamas"],
  ]);
  assert.deepEqual(rows[1].cells.map((cell) => cell.state), ["same", "different", "same", "unknown"]);
  assert.deepEqual(filterCounts(view), { all: 3, different: 1, missing: 1 });
  assert.deepEqual(skillRows(view, "polish").map((row) => row.name), ["better-ui"]);
  assert.deepEqual(skillRows(view, "", "different").map((row) => row.name), ["review"]);
});

test("machine summaries count missing skills that can be copied, and an offline machine says copies wait", () => {
  const summaries = machineSummaries(view);
  assert.equal(summaries[0].detail, "2 skills · 1 missing");
  assert.deepEqual(summaries[0].missing, ["deploy"]);
  assert.equal(summaries[1].detail, "3 skills · 1 different");
  assert.deepEqual(summaries[2].missing, [], "a copy already on its way is not missing");
  assert.equal(summaries[3].detail, "Offline · copies wait for it");
  assert.deepEqual(missingRequests(view, "mac"), [{ name: "deploy", from: "kdi", to: [{ machine: "mac", homes: ["codex"] }] }]);
});

test("copy targets say what each machine has, and Replace sends only the versions the user saw", () => {
  const review = view.skills[1];
  const source = defaultSource(view, review);
  assert.equal(source.id, "mac", "this machine holds the common version");
  assert.deepEqual(sourceHomes(review, "mac"), ["agents", "claude"], "a linked home counts as its own");
  const targets = copyTargets(view, review, "mac");
  assert.deepEqual(targets.map((target) => [target.machine.id, target.state, target.preselected]), [
    ["kdi", "different", false],
    ["win", "same", false],
    ["vps", "offline", false],
  ]);
  const kdi = targets.filter((target) => target.machine.id === "kdi");
  assert.deepEqual(copyRequest(review, source, kdi, ["claude"], false), { name: "review", to: [{ machine: "kdi", homes: ["claude"] }] });
  assert.deepEqual(copyRequest(review, source, kdi, ["claude"], true), { name: "review", to: [{ machine: "kdi", homes: ["claude"], replaces: ["r2"] }] });
  assert.equal(copyButtonLabel(kdi, true), "Replace on os-kdi");
  assert.equal(copyButtonLabel(targets, false), "Copy to 3 machines");
  assert.equal(copyButtonLabel(targets, true), "Copy and replace", "only os-kdi is replaced");
  const deploy = copyRequest(view.skills[2], machines[1], [], ["codex"], false);
  assert.equal(deploy.from, "kdi", "another machine sends it");
});

test("homes name the harnesses that read them", () => {
  assert.equal(readersText("agents"), "Codex, Cursor, OpenCode, Oh My Pi, Antigravity, Grok Build, and Muse Code");
  assert.deepEqual(harnessesOf(["claude", "pi"]), ["claude-code", "cursor", "opencode", "pi", "omp"]);
});

// #368: the composer offers only what the chat's machine lacks, from a machine that is online, into a home its agent reads.
test("skills elsewhere leave out what the target has or lists, and never come from an offline machine", () => {
  const offline = { ...view, skills: [...view.skills, { name: "vps-only", machines: [{ machine_id: "vps", copies: [copy("agents", "v1")] }], versions: ["v1"], differs: false }] };
  // satyamas lacks deploy (on os-kdi); vps-only is only on an offline machine.
  assert.deepEqual(skillsElsewhere(offline, "win").map(({ entry, source }) => [entry.name, source.id]), [["deploy", "kdi"]]);
  // A name the target's own list already has (a project skill, a plugin) is not offered.
  assert.deepEqual(skillsElsewhere(offline, "win", new Set(["deploy"])), []);
  // The machine the view was read on is the default target.
  assert.deepEqual(skillsElsewhere(offline, undefined).map(({ entry }) => entry.name), ["deploy"]);
  // deploy is only in ~/.codex/skills on os-kdi: Claude Code on satyamas would never read it there.
  const [deploy] = skillsElsewhere(offline, "win");
  assert.deepEqual(copyHereRequest(deploy.entry, deploy.source, "win", "claude-code"), { name: "deploy", from: "kdi", to: [{ machine: "win", homes: ["codex", "claude"] }] });
  assert.deepEqual(copyHereRequest(deploy.entry, deploy.source, "win", "codex").to[0].homes, ["codex"]);
});

test("an answer without machines (older daemon, no network, stub) lists nothing elsewhere and never throws", () => {
  for (const raw of [undefined, null, {}, { skills: view.skills }, { machines: null }, "error", []]) {
    assert.equal(normalizeSkillsView(raw), null);
    assert.equal(viewMachine(raw, null), null);
    assert.deepEqual(skillsElsewhere(raw, "win"), []);
  }
  const partial = normalizeSkillsView({ machines, skills: [{ name: "deploy" }, { name: "lint", machines: [{ machine_id: "kdi" }], versions: null }, { description: "no name" }] });
  assert.deepEqual(partial.skills.map((entry) => [entry.name, entry.machines, entry.versions]), [["deploy", [], []], ["lint", [{ machine_id: "kdi", copies: [] }], []]]);
  assert.deepEqual(skillsElsewhere(partial, "win"), []);
  assert.deepEqual(normalizeSkillsView(view), view);
});

test("an ordinary folder with a skill's name is different, never missing, and Replace names its fingerprint", () => {
  const occupied = { name: "deploy", home: "codex", path: "/x/codex/deploy", fingerprint: "f1" };
  const withFolder = {
    machines,
    skills: [{ name: "deploy", machines: [{ machine_id: "kdi", copies: [copy("codex", "d1")] }, { machine_id: "win", copies: [], occupied: [occupied] }], versions: ["d1"], differs: false }],
  };
  const [row] = skillRows(withFolder);
  assert.equal(row.status, "different");
  assert.match(row.statusText, /A folder with this name on satyamas/);
  assert.deepEqual(machineSummaries(withFolder).find((summary) => summary.machine.id === "win").missing, [], "never bulk-copied over");
  assert.deepEqual(missingRequests(withFolder, "win"), []);
  assert.deepEqual(skillsElsewhere(withFolder, "win"), [], "the composer never offers to copy over a folder");
  const targets = copyTargets(withFolder, withFolder.skills[0], "kdi");
  const win = targets.find((target) => target.machine.id === "win");
  assert.deepEqual([win.state, win.detail, win.preselected], ["different", "Has a folder with this name", false]);
  assert.deepEqual(copyRequest(withFolder.skills[0], machines[1], [win], ["codex"], false), { name: "deploy", from: "kdi", to: [{ machine: "win", homes: ["codex"] }] });
  assert.deepEqual(copyRequest(withFolder.skills[0], machines[1], [win], ["codex"], true).to[0].replaces_ordinary, [{ home: "codex", fingerprint: "f1" }]);
  assert.equal(copyRequest(withFolder.skills[0], machines[1], [win], ["agents"], true).to[0].replaces_ordinary, undefined, "a folder outside the chosen homes is not agreed to");
  assert.equal(copyButtonLabel([win], true), "Replace on satyamas");
});

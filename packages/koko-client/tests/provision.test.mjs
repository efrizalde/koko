import { test } from "node:test";
import assert from "node:assert/strict";
import {
  baseName, defaultEnvFiles, defaultPath, displayPath, expandPath, formatSize, joinPath, notYetDetail, pathAccepted, provisionAnswer,
  partialGroupDetail, provisionAddLabel, provisionCardInput, provisionFraction, provisionRecordText, provisionSource, provisionStatusText, provisionTargets, targetDetail,
} from "../src/provision.ts";

test("paths read the way the target spells them", () => {
  assert.equal(displayPath("/home/me/projects/koko", "/home/me", "linux"), "~/projects/koko");
  assert.equal(displayPath("/home/me", "/home/me/", "linux"), "~");
  assert.equal(displayPath("/home/meow/x", "/home/me", "linux"), "/home/meow/x", "a prefix that is not the folder");
  assert.equal(displayPath("D:\\code\\koko", "C:\\Users\\Bagus", "windows"), "D:\\code\\koko");
  assert.equal(joinPath("D:\\code\\", "koko", "windows"), "D:\\code\\koko");
  assert.equal(joinPath("C:\\Users\\Bagus", "koko"), "C:\\Users\\Bagus\\koko", "a drive path is Windows even without the OS");
  assert.equal(joinPath("/home/me/projects/", "koko", "linux"), "/home/me/projects/koko");
  assert.equal(baseName("D:\\code\\koko"), "koko");
  assert.equal(baseName("/a/b/"), "b");
});

test("the sheet starts on a usable folder and every detected env file", () => {
  const plan = { suggested_path: "/h/projects/koko", path_check: { state: "free", path: "/h/projects/koko", message: "" } };
  assert.equal(defaultPath(plan), "/h/projects/koko");
  assert.equal(defaultPath({ suggested_path: "/h/p/koko-2", path_check: { state: "not_empty", path: "/h/x", message: "" } }), "/h/p/koko-2");
  assert.equal(defaultPath({ suggested_path: null, path_check: { state: "unknown", path: "", message: "" } }), "");
  assert.ok(pathAccepted({ state: "same_repo" }) && pathAccepted({ state: "unknown" }) && !pathAccepted({ state: "not_empty" }) && !pathAccepted({ state: "forbidden" }));
  assert.deepEqual(defaultEnvFiles([{ path: ".env", size: 1, selected: true }, { path: "x/.env", size: 1, selected: false }]), [".env"]);
  assert.deepEqual(provisionAnswer("/p", [".env"]), { decision: "submit", response: { path: "/p", env_files: [".env"] } });
  assert.equal(formatSize(812), "812 B");
  assert.equal(formatSize(4200), "4.2 KB");
  assert.equal(formatSize(52_400_000), "52.4 MB");
  assert.equal(formatSize(9_949), "9.9 KB");
  assert.equal(formatSize(9_999), "10 KB");
  assert.equal(formatSize(999_499), "999 KB");
  assert.equal(formatSize(999_500), "1.0 MB");
  assert.equal(formatSize(999_949_999), "999.9 MB");
  assert.equal(formatSize(999_950_000), "1.00 GB");
});

test("any machine can send and any other can take it", () => {
  const members = [
    { machineId: "mac", machineName: "MacBook", online: true },
    { machineId: "win", machineName: "Windows PC", online: true },
    { machineId: "vps", machineName: "VPS", online: false },
    { machineId: "kdi", machineName: "os-kdi", online: true },
    { machineId: "old", machineName: "Old", online: true, member: false },
  ];
  const targets = provisionTargets(members, new Set(["win", "kdi"]), "win");
  assert.deepEqual(targets.map((t) => [t.machineId, t.has]), [["mac", false], ["vps", false], ["kdi", true]]);
  assert.equal(targetDetail(targets[2], "koko"), "Already has koko");
  assert.equal(targetDetail(targets[1], "koko"), "Offline · sends when it returns");
  assert.equal(provisionSource([{ machineId: "win", online: true }, { machineId: "mac", online: true }], "mac"), "mac", "the one asked for");
  assert.equal(provisionSource([{ machineId: "win", online: false }, { machineId: "mac", online: true }], "win"), "mac", "an online one when it is offline");
  assert.equal(provisionSource([{ machineId: "win", online: false }], "win"), null);
  assert.equal(notYetDetail("os-kdi", "~/projects/koko"), "Not on os-kdi yet · will be added to ~/projects/koko");
});

test("progress and records read as sentences", () => {
  const base = { target_name: "os-kdi", detail: "Sending the repository to os-kdi", bytes_sent: 2_000_000, bytes_total: 8_000_000 };
  assert.equal(provisionStatusText({ ...base, phase: "sending" }), "Sending the repository to os-kdi · 2.0 MB of 8.0 MB");
  assert.equal(provisionFraction({ ...base, phase: "sending" }), 0.25);
  assert.equal(provisionFraction({ ...base, phase: "cloning" }), null);
  assert.equal(provisionStatusText({ ...base, phase: "done", result: { env_written: [".env", "a/.env"] } }), "Added to os-kdi · 2 env files copied");
  assert.equal(provisionStatusText({ ...base, phase: "failed", error: "D:\\x already holds other files." }), "D:\\x already holds other files.");
  const approval = { tool_name: "koko_project_provision", input: { operation_id: "o", then: "delegate", plan: { project_name: "koko", target: { id: "k", name: "os-kdi", os: "linux", online: true }, target_home: "/home/u", env_files: [] } } };
  const input = provisionCardInput(approval);
  assert.ok(input);
  assert.equal(provisionCardInput({ tool_name: "Bash", input: {} }), null);
  assert.equal(provisionRecordText(input, null), "Waiting to add koko to os-kdi");
  assert.equal(provisionRecordText(input, { decision: "submit", response: { path: "/home/u/projects/koko" } }), "Adding koko to os-kdi · ~/projects/koko");
  assert.equal(provisionRecordText(input, { decision: "deny" }), "Did not add koko to os-kdi");
});

test("a folder shown with ~ is sent as the target's absolute path and shown the same again", () => {
  const home = "/home/me";
  assert.equal(expandPath("~/projects/koko", home, "linux"), "/home/me/projects/koko");
  assert.equal(expandPath(" ~ ", home, "linux"), "/home/me");
  assert.equal(displayPath(expandPath("~/projects/koko", home, "linux"), home, "linux"), "~/projects/koko");
  assert.equal(expandPath("~other/x", home, "linux"), "~other/x");
  assert.equal(expandPath("/srv/x", home, "linux"), "/srv/x");
  assert.equal(expandPath("~/x", null, "linux"), "~/x");
  assert.equal(expandPath("~/code/x", "C:\\Users\\Bagus", "windows"), "C:\\Users\\Bagus\\code\\x");
  assert.equal(expandPath("D:\\projects\\x", "C:\\Users\\Bagus", "windows"), "D:\\projects\\x");
});


test("partial groups name their availability and offer only the missing repositories", () => {
  const plan = { project_name: "koko", target: { name: "os-kdi" }, members: [
    { path: "web", target_path: "api", present: true },
    { path: "local", target_path: "local", present: false },
    { path: "worker", target_path: "worker", present: false },
  ] };
  assert.equal(partialGroupDetail(plan), "os-kdi has 1 of 3 repos of koko");
  assert.equal(provisionAddLabel(plan), "Add the 2 missing");
  assert.equal(partialGroupDetail({ ...plan, members: [] }), null);
  assert.equal(provisionAddLabel({ ...plan, members: [] }), "Add to os-kdi");
});


test("bulk setup excludes complete groups, keeps partial and offline targets", async () => {
  const { completeProvisionProject } = await import("../src/provision.ts");
  const source = { kind: "group", repos: [{ root_commit: "api" }, { root_commit: "web" }], members: [{ path: "api", status: "ok" }, { path: "web", status: "ok" }] };
  const partial = { ...source, members: [{ path: "api", status: "ok" }, { path: "web", status: "not_git" }] };
  const having = new Set([["source", source], ["full", source], ["partial", partial]].filter(([, project]) => completeProvisionProject(source, project)).map(([id]) => id));
  const targets = provisionTargets(["source", "full", "partial", "offline"].map((machineId) => ({ machineId, machineName: machineId, online: machineId !== "offline" })), having, "source").filter((target) => !target.has);
  assert.deepEqual(targets.map((target) => target.machineId), ["partial", "offline"]);
  assert.equal(completeProvisionProject(source, undefined), false);
  assert.equal(completeProvisionProject(source, { ...source, repos: [{ root_commit: "other" }] }), false);
});

// A pull request read asks the best checkout first and never waits for the paired computer (#241):
// the thread's own project, the same repository on the thread's machine, other reachable machines,
// then cached ones. Attempts are sequential and stop at the first answer.
import assert from "node:assert/strict";
import test from "node:test";
import { connectivitySignature, prCandidates, prProjectCandidates, prRepositoryLabel, readFromCandidates, repoSlug } from "../src/state/prCandidatesModel.ts";

const project = (id, remote, extra = {}) => ({ id, name: id, path: `/work/${id}`, is_git: true, brief_in_all_threads: false, created_at: "", updated_at: "", repo: remote ? { remote } : null, ...extra });
const logical = (instances) => ({ key: "k", name: "app", spaceId: null, instances, primary: instances[0], colorSeed: "app" });
const instance = (machineId, proj, offline = false) => ({ machineId, project: proj, offline });
const machines = [
  { machineId: "mac", name: "Mac", status: "offline", offline: true, isLocal: true, glyph: "laptop", showGlyph: true },
  { machineId: "vps", name: "VPS", status: "online", offline: false, isLocal: false, glyph: "server", showGlyph: true },
  { machineId: "pc", name: "SatyaMas", status: "online", offline: false, isLocal: false, glyph: "desktop", showGlyph: true },
];
const app = logical([
  instance("mac", project("app-mac", "git@github.com:acme/app.git"), true),
  instance("vps", project("app-vps", "https://github.com/acme/app")),
  instance("pc", project("app-pc", "https://github.com/acme/app.git")),
]);
const other = logical([instance("pc", project("docs-pc", "https://github.com/acme/docs"))]);
const group = logical([
  instance("vps", project("grp-vps", "https://github.com/acme/app", { kind: "group", repos: [{ remote: "https://github.com/acme/app" }, { remote: "https://github.com/acme/docs" }], members: [{ path: "app", name: "app", status: "ok" }, { path: "docs", name: "docs", status: "ok" }] })),
]);

test("repository slugs come from the remotes daemons report", () => {
  assert.equal(repoSlug("git@github.com:Acme/App.git"), "acme/app");
  assert.equal(repoSlug("https://github.com/acme/app/"), "acme/app");
  // The suffix is part of the remote spelling, not the repository name, in any case.
  assert.equal(repoSlug("git@github.com:Acme/App.GIT"), "acme/app");
  assert.equal(repoSlug("https://gitlab.com/acme/app"), null);
  // A lookalike host, or a path that only contains the host name, is not GitHub.
  assert.equal(repoSlug("https://notgithub.com/acme/app"), null);
  assert.equal(repoSlug("https://github.com.evil.example/acme/app"), null);
  assert.equal(repoSlug("https://evil.example/github.com/acme/app"), null);
  // The remote spellings daemons already report keep reading as before.
  assert.equal(repoSlug("git://github.com/acme/app.git"), "acme/app");
  assert.equal(repoSlug("ssh://git@github.com/acme/app.git"), "acme/app");
  assert.equal(repoSlug("https://www.github.com/acme/app"), "acme/app");
  // A checkout cloned over SSH on port 443 reports the SSH host alias
  // with the port; it is the same repository, as the daemon reads it.
  assert.equal(repoSlug("ssh://git@ssh.github.com:443/acme/app.git"), "acme/app");
  assert.equal(repoSlug("ssh://git@github.com:22/acme/app.git"), "acme/app");
  assert.equal(repoSlug("https://github.com:443/acme/app"), "acme/app");
  assert.equal(repoSlug("git@ssh.github.com:acme/app.git"), "acme/app");
  // The alias does not widen the host: a lookalike suffix is not GitHub,
  // and a non-numeric port is not a port.
  assert.equal(repoSlug("ssh://git@ssh.github.com.evil.example/acme/app"), null);
  assert.equal(repoSlug("https://github.com:abc/acme/app"), null);
  assert.equal(repoSlug(null), null);
});

test("ranking prefers the thread's project, then its machine, then reachable, then cached", () => {
  const ranked = prCandidates({ projects: [other, app], machines, slug: "acme/app", thread: { machineId: "pc", projectId: "app-pc" } });
  assert.deepEqual(ranked.map((c) => c.projectId), ["app-pc", "app-vps", "app-mac"]);
  assert.deepEqual(ranked.map((c) => c.machineName), ["SatyaMas", "VPS", "Mac"]);
});

test("without a thread, reachable checkouts lead and cached ones trail", () => {
  const ranked = prCandidates({ projects: [app], machines, slug: "acme/app" });
  assert.deepEqual(ranked.map((c) => c.projectId), ["app-vps", "app-pc", "app-mac"]);
});

test("a group checkout of the repository is a candidate whose member resolves later", () => {
  const ranked = prCandidates({ projects: [group], machines, slug: "acme/docs" });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].group, true);
  assert.equal(ranked[0].repo, undefined);
});

test("the sheet's candidates are every checkout of the navigated project, navigated first in its tier", () => {
  const ranked = prProjectCandidates({ projects: [app], machines, projectId: "app-pc", thread: { machineId: "vps", projectId: "app-vps" } });
  assert.deepEqual(ranked.map((c) => c.projectId), ["app-vps", "app-pc", "app-mac"]);
  const fromList = prProjectCandidates({ projects: [app], machines, projectId: "app-pc" });
  assert.deepEqual(fromList.map((c) => c.projectId), ["app-pc", "app-vps", "app-mac"]);
});

test("an unlisted project still gets one candidate, so the read runs without a connection gate", () => {
  assert.deepEqual(prProjectCandidates({ projects: [], machines: [], projectId: "solo" }), [{ projectId: "solo", offline: false }]);
});

test("attempts stop at the first answer and never ask later candidates", async () => {
  const asked = [];
  const result = await readFromCandidates(
    prCandidates({ projects: [app], machines, slug: "acme/app", thread: { machineId: "pc", projectId: "app-pc" } }),
    async (candidate) => {
      asked.push(candidate.projectId);
      if (candidate.projectId !== "app-vps") throw new Error("offline");
      return { title: "Ship it" };
    },
    (error) => error.message === "offline",
  );
  assert.deepEqual(asked, ["app-pc", "app-vps"]);
  assert.equal(result.candidate.projectId, "app-vps");
});

test("a sleeping paired computer does not block a read another machine serves", async () => {
  const ranked = prCandidates({ projects: [app], machines, slug: "acme/app", thread: { machineId: "mac", projectId: "app-mac" } });
  assert.equal(ranked[0].projectId, "app-mac");
  const result = await readFromCandidates(
    ranked,
    async (candidate) => {
      if (candidate.offline) throw new Error("Mac is offline. Try again when it reconnects.");
      return "detail";
    },
    (error) => /offline/.test(error.message),
  );
  assert.equal(result.candidate.machineId, "vps");
});

test("when every candidate fails, a reachable machine's problem wins over offline noise", async () => {
  await assert.rejects(
    readFromCandidates(
      prCandidates({ projects: [app], machines, slug: "acme/app" }),
      async (candidate) => {
        throw new Error(candidate.offline ? "offline" : "Install GitHub CLI");
      },
      (error) => error.message === "offline",
    ),
    /Install GitHub CLI/,
  );
});

test("the connectivity signature changes exactly when a reconnect should retry a failed read", () => {
  const before = prCandidates({ projects: [app], machines, slug: "acme/app" });
  const signature = connectivitySignature(7, "closed", before);
  assert.equal(connectivitySignature(7, "closed", before), signature);
  assert.notEqual(connectivitySignature(8, "closed", before), signature);
  assert.notEqual(connectivitySignature(7, "open", before), signature);
  const macBack = before.map((c) => (c.machineId === "mac" ? { ...c, offline: false } : c));
  assert.notEqual(connectivitySignature(7, "closed", macBack), signature);
});

test("the sheet header names the repository before any read answers", () => {
  assert.equal(prRepositoryLabel(project("app", "https://github.com/acme/app")), "acme/app");
  assert.equal(prRepositoryLabel(project("app", null)), "app");
  const grp = project("grp", "https://github.com/acme/app", { kind: "group", members: [{ path: "docs", name: "Docs", status: "ok" }] });
  assert.equal(prRepositoryLabel(grp, "docs"), "grp / Docs");
  assert.equal(prRepositoryLabel(undefined), "Pull request");
});

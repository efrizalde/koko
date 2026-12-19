import { expect, test } from "bun:test";
import { parsePrLink, repoSlugOfRemote, resolvePrLink } from "./pullRequests.ts";
import type { Project } from "./types.ts";

const project = (partial: Partial<Project>): Project =>
  ({ id: "p1", name: "App", path: "/app", is_git: true, brief_in_all_threads: false, created_at: "", updated_at: "", ...partial }) as Project;

test("a complete pull request link parses, with trailing path, query or fragment", () => {
  expect(parsePrLink("https://github.com/acme/app/pull/42")).toEqual({ slug: "acme/app", number: 42 });
  expect(parsePrLink("  https://github.com/Acme/App/pull/42/files?diff=split#discussion  ")).toEqual({ slug: "acme/app", number: 42 });
});

test("partial text, lookalike hosts and malformed numbers do not parse", () => {
  for (const value of [
    "42",
    "#42",
    "fix the parser",
    "github.com/acme/app/pull/42",
    "http://github.com/acme/app/pull/42",
    "https://github.com.evil.example/acme/app/pull/42",
    "https://notgithub.com/acme/app/pull/42",
    "https://github.com/acme/app/pull/0",
    "https://github.com/acme/app/pull/42evil",
    "https://github.com/acme/app/issues/42",
    "see https://github.com/acme/app/pull/42 please",
  ])
    expect(parsePrLink(value)).toBeNull();
});

test("repository remotes reduce to their slug only for GitHub", () => {
  expect(repoSlugOfRemote("github.com/acme/app")).toBe("acme/app");
  expect(repoSlugOfRemote("git@github.com:acme/app.git")).toBe("acme/app");
  expect(repoSlugOfRemote("https://github.com/Acme/App.git")).toBe("acme/app");
  expect(repoSlugOfRemote("gitlab.com/acme/app")).toBeNull();
  expect(repoSlugOfRemote("github.com.evil.example/acme/app")).toBeNull();
  expect(repoSlugOfRemote(null)).toBeNull();
});

test("a pasted link resolves through a loaded row first, keeping the group member", () => {
  const group = project({ id: "g1", kind: "group", repos: [{ remote: "github.com/acme/docs" }] });
  const rows = [{ project: group, pr: { number: 7, repo: "docs", url: "https://github.com/acme/docs/pull/7" } }];
  expect(resolvePrLink({ slug: "acme/docs", number: 7 }, [group], rows)).toEqual({
    kind: "open",
    projectId: "g1",
    repo: "docs",
    number: 7,
  });
});

test("a link outside the loaded rows resolves by project remote, group identity, or not at all", () => {
  const single = project({ id: "s1", repo: { remote: "github.com/acme/app" } });
  const group = project({ id: "g1", kind: "group", repo: { remote: "github.com/acme/web" }, repos: [{ remote: "github.com/acme/docs" }] });
  expect(resolvePrLink({ slug: "acme/app", number: 99 }, [single, group], [])).toEqual({ kind: "open", projectId: "s1", number: 99 });
  expect(resolvePrLink({ slug: "acme/docs", number: 99 }, [single, group], [])).toEqual({ kind: "group", projectId: "g1", number: 99 });
  expect(resolvePrLink({ slug: "other/repo", number: 1 }, [single, group], [])).toBeNull();
});

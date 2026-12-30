import { expect, test } from "bun:test";
import { findPromptLinkProject, promptLinkRepoRemote } from "./promptLinks.ts";

test("a named repo reads as its origin", () => {
  expect(promptLinkRepoRemote("https://github.com/Owner/Repo/pull/45")).toBe("github.com/owner/repo");
  expect(promptLinkRepoRemote("git@gitlab.com:group/sub/repo.git")).toBe("gitlab.com/group/sub/repo");
  expect(promptLinkRepoRemote("github.com/owner/repo")).toBe("github.com/owner/repo");
});

test("an encoded separator does not become a path segment", () => {
  expect(promptLinkRepoRemote("https://github.com/owner%2Fevil/repo")).toBeUndefined();
  expect(promptLinkRepoRemote("https://github.com/owner/repo%2Fextra")).toBeUndefined();
  expect(promptLinkRepoRemote("https://gitlab.com/group%2Fsub/repo")).toBeUndefined();
  expect(promptLinkRepoRemote("github.com/owner%3Fq/repo")).toBeUndefined();
  expect(promptLinkRepoRemote("github.com/owner%5Cevil/repo")).toBeUndefined();
});

test("a link with an encoded separator matches no project", () => {
  const projects = [
    { id: "a", name: "repo", path: "/work/repo", repo: { remote: "gitlab.com/group/sub/repo" } },
  ];
  expect(findPromptLinkProject(projects, "https://gitlab.com/group%2Fsub/repo")).toBeUndefined();
  expect(findPromptLinkProject(projects, "https://gitlab.com/group/sub/repo")?.id).toBe("a");
});

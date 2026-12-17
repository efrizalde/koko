import { expect, test } from "bun:test";
import { workspaceProgressLabel } from "./groups.ts";

test("worktree progress label names the repository, phase, and checkout progress", () => {
  expect(workspaceProgressLabel({ done: 0, total: 1 })).toBe("Preparing worktree…");
  expect(workspaceProgressLabel({ done: 0, total: 1, name: "koko", phase: "preparing" })).toBe(
    "Preparing koko worktree…",
  );
  expect(workspaceProgressLabel({ done: 0, total: 1, name: "koko", phase: "fetching" })).toBe("Fetching koko…");
  expect(
    workspaceProgressLabel({
      done: 0,
      total: 1,
      name: "koko",
      phase: "checking-out",
      percent: 42,
      items_done: 1234,
      items_total: 2940,
    }),
  ).toBe("Preparing worktree… koko 42% (1,234 of 2,940 files)");
  expect(workspaceProgressLabel({ done: 0, total: 1, phase: "fetching", percent: 7 })).toBe("Fetching… 7%");
});

test("group worktree progress label counts repositories and names the current one", () => {
  expect(workspaceProgressLabel({ done: 1, total: 3 })).toBe("Preparing worktrees… 1 of 3");
  expect(workspaceProgressLabel({ done: 1, total: 3, name: "web", phase: "preparing" })).toBe(
    "Preparing worktrees… 1 of 3 · web",
  );
  expect(
    workspaceProgressLabel({ done: 1, total: 3, name: "web", phase: "checking-out", percent: 42 }),
  ).toBe("Preparing worktrees… 1 of 3 · web 42%");
  expect(workspaceProgressLabel({ done: 1, total: 3, name: "web", step: "seeding" })).toBe(
    "Seeding dependencies for web…",
  );
  expect(workspaceProgressLabel({ done: 0, total: 1, step: "seeding" })).toBe("Seeding dependencies…");
});

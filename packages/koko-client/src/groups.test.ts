import { expect, test } from "bun:test";
import { cloneProgressLabel, workspaceProgressLabel } from "./groups.ts";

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

test("clone progress label shows phase, percent, size, and rate", () => {
  expect(cloneProgressLabel(null)).toBe("Adding…");
  expect(cloneProgressLabel({ phase: "fetching", percent: 42, bytes_done: 1572864, bytes_per_sec: 4194304 })).toBe(
    "Cloning 42% · 1.5 MB · 4 MB/s",
  );
  expect(cloneProgressLabel({ phase: "checking-out", percent: 90 })).toBe("Checking out 90%");
  expect(cloneProgressLabel({ phase: "fetching", percent: 42, bytes_done: 1572864, bytes_per_sec: 4194304 }, true)).toBe("Cloning 42%");
});

import { expect, test } from "bun:test";
import { addExistingProjects, draftFromProject, existingProjectChoices } from "./projectRoots.ts";
import { FREE_CHAT_PROJECT_ID, type Project, type RootCandidate } from "./types.ts";

const project = (id: string, name: string, path: string): Project =>
  ({ id, name, path, is_git: true, brief_in_all_threads: false, created_at: "", updated_at: "" }) as Project;

const candidate = (path: string, alias: string, problem?: RootCandidate["problem"]): RootCandidate => ({
  path,
  canonical: path,
  alias,
  is_git: true,
  access: "read_write",
  problem: problem ?? null,
});

test("existing project choices skip itself, free chat, the main folder and draft rows", () => {
  const main = project("a", "Web", "/dev/web");
  const draft = draftFromProject(
    { ...main, roots: [{ id: "r1", alias: "api", path: "/srv/api", is_git: true, status: "ok" }] },
    "here",
  );
  const choices = existingProjectChoices(
    [
      main,
      project(FREE_CHAT_PROJECT_ID, "Free chat", "/dev/free"),
      project("b", "Web copy", "/dev/web/"),
      project("c", "API", "/srv/api"),
      project("d", "Specs", "/design/specs"),
    ],
    main,
    draft,
  );
  expect(choices.map((choice) => choice.id)).toEqual(["d"]);
});

test("an added project takes its project name, and a taken name keeps the folder alias", () => {
  const main = project("a", "Web", "/dev/web");
  const draft = draftFromProject(main, "here");
  const next = addExistingProjects(draft, { hostId: "here", projectId: "a" }, [
    { project: { name: "Billing API" }, candidate: candidate("/srv/api", "api") },
    { project: { name: "Billing API" }, candidate: candidate("/other/api", "api-2") },
  ]);
  expect(next.rows.map((row) => row.alias)).toEqual(["Billing API", "api-2"]);
  expect(next.rows.map((row) => row.path)).toEqual(["/srv/api", "/other/api"]);
});

test("a refused project stays as a problem row and a stale answer changes nothing", () => {
  const main = project("a", "Web", "/dev/web");
  const draft = draftFromProject(main, "here");
  const cycle = { kind: "project_cycle" as const, message: "That project already includes this one." };
  const next = addExistingProjects(draft, { hostId: "here", projectId: "a" }, [
    { project: { name: "API" }, candidate: candidate("/srv/api", "api", cycle) },
  ]);
  expect(next.rows[0]?.problem?.kind).toBe("project_cycle");
  const stale = addExistingProjects(draft, { hostId: "elsewhere", projectId: "a" }, [
    { project: { name: "API" }, candidate: candidate("/srv/api", "api") },
  ]);
  expect(stale.rows).toEqual([]);
});

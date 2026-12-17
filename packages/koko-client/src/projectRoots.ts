// Additional folders of a project (#997): pure helpers shared by GPUIX and mobile, so both clients edit the
// same draft the same way. The daemon owns validation (`projects.roots.preview` / `projects.roots.apply`);
// these rules mirror it so the editor can explain a problem before a call fails, and they never decide access.
//
// The flow is one batch, one save: picked folders are previewed into a draft, the user reviews Main, paths,
// access and aliases, and Save sends the whole list once with the revision the draft started from. Cancel drops
// the draft; a failed save keeps it. A draft is bound to the machine it was loaded from, so a stale response or a
// switch to another computer can never send one machine's folders to another.
import type {
  Project,
  ProjectRoot,
  ProjectRootId,
  ProjectsRootsApplyParams,
  RootAccess,
  RootCandidate,
  RootIssue,
  RootProblem,
} from "./types.ts";
import { PROJECT_ROOTS_FEATURE, PROJECT_ROOTS_MAX } from "./types.ts";

/** A project's saved additional folders, in display order. */
export const projectRoots = (project: Pick<Project, "roots"> | null | undefined): ProjectRoot[] => project?.roots ?? [];

/** The daemon answers `projects.roots.*`. Without it the Folders editor stays hidden and legacy flows are untouched. */
export const supportsProjectRoots = (features: readonly string[] | null | undefined): boolean =>
  (features ?? []).includes(PROJECT_ROOTS_FEATURE);

/** One row of the editor: a saved folder or one picked in this session. */
export interface DraftRoot {
  /** Stable React key; the saved id, or `new:<path>`. */
  key: string;
  /** Saved folders only. */
  id?: ProjectRootId;
  path: string;
  alias: string;
  access: RootAccess;
  isGit: boolean;
  branch?: string | null;
  /** The checkout this subfolder belongs to, when it is not the top level. */
  gitTopLevel?: string | null;
  /** A saved folder that is gone from disk. */
  missing: boolean;
  /** Why the daemon refuses this row; a draft with any problem can't be saved. */
  problem?: RootProblem | null;
}

export interface RootsDraft {
  projectId: string;
  /** The machine the draft was loaded from; responses for another machine are discarded. */
  hostId: string;
  /** `roots_revision` the draft started from. */
  revision: number;
  rows: DraftRoot[];
  /** The saved list, to tell whether anything changed. */
  saved: DraftRoot[];
}

const savedRow = (root: ProjectRoot): DraftRoot => ({
  key: root.id,
  id: root.id,
  path: root.path,
  alias: root.alias,
  access: root.access ?? "read_only",
  isGit: !!root.is_git,
  gitTopLevel: root.git_top_level ?? null,
  missing: root.status === "missing",
});

export function draftFromProject(project: Project, hostId: string): RootsDraft {
  const saved = projectRoots(project).map(savedRow);
  return { projectId: project.id, hostId, revision: project.roots_revision ?? 0, rows: saved.map((row) => ({ ...row })), saved };
}

/** Folder paths already in the draft, for `projects.roots.preview`'s `draft`. */
export const draftPaths = (draft: RootsDraft): string[] => draft.rows.filter((row) => !row.problem).map((row) => row.path);

/** Compare paths the way the daemon's machine will: by component, without case where volumes usually ignore it. */
export function samePath(a: string, b: string, foldCase: boolean): boolean {
  const norm = (p: string) => {
    const trimmed = p.replace(/[\\/]+$/, "");
    return foldCase ? trimmed.toLowerCase() : trimmed;
  };
  return norm(a) === norm(b);
}

/**
 * Add a previewed batch. Rows already in the draft (same canonical path) are skipped, so picking a folder twice,
 * across batches or drives, adds it once. Rows with a problem are kept and shown, so the user sees why and can
 * remove them; they block Save until removed. Returns the draft unchanged when the response is for another
 * machine or another project (a stale answer after a switch).
 */
export function addCandidates(
  draft: RootsDraft,
  target: { hostId: string; projectId: string },
  candidates: readonly RootCandidate[],
  foldCase = false,
): RootsDraft {
  if (target.hostId !== draft.hostId || target.projectId !== draft.projectId) return draft;
  const rows = [...draft.rows];
  for (const candidate of candidates) {
    const path = candidate.canonical ?? candidate.path;
    if (rows.some((row) => samePath(row.path, path, foldCase))) continue;
    // A saved folder the user removed earlier in this draft comes back as itself, not as a new id.
    const saved = candidate.existing_root_id ? draft.saved.find((row) => row.id === candidate.existing_root_id) : undefined;
    if (saved) {
      rows.push({ ...saved });
      continue;
    }
    rows.push({
      key: `new:${path}`,
      path,
      alias: candidate.alias,
      access: candidate.access ?? (candidate.is_git ? "read_write" : "read_only"),
      isGit: !!candidate.is_git,
      branch: candidate.branch ?? null,
      gitTopLevel: candidate.git_top_level ?? null,
      missing: false,
      problem: candidate.problem && candidate.problem.kind !== "duplicate" ? candidate.problem : null,
    });
  }
  return { ...draft, rows };
}

const update = (draft: RootsDraft, key: string, change: (row: DraftRoot) => DraftRoot): RootsDraft => ({
  ...draft,
  rows: draft.rows.map((row) => (row.key === key ? change(row) : row)),
});

export const removeRoot = (draft: RootsDraft, key: string): RootsDraft => ({ ...draft, rows: draft.rows.filter((row) => row.key !== key) });
export const setRootAccess = (draft: RootsDraft, key: string, access: RootAccess): RootsDraft =>
  update(draft, key, (row) => ({ ...row, access }));
export const setRootAlias = (draft: RootsDraft, key: string, alias: string): RootsDraft =>
  update(draft, key, (row) => ({ ...row, alias, problem: row.problem?.kind?.startsWith("alias_") ? null : row.problem }));

/** Move a row up (-1) or down (+1). */
export function moveRoot(draft: RootsDraft, key: string, by: -1 | 1): RootsDraft {
  const index = draft.rows.findIndex((row) => row.key === key);
  const to = index + by;
  if (index < 0 || to < 0 || to >= draft.rows.length) return draft;
  const rows = [...draft.rows];
  [rows[index], rows[to]] = [rows[to], rows[index]];
  return { ...draft, rows };
}

const ALIAS_MAX = 64;
/** The alias problem the daemon would report, checked locally so the field explains itself while typing. */
export function aliasProblem(draft: RootsDraft, key: string): string | null {
  const row = draft.rows.find((r) => r.key === key);
  if (!row) return null;
  const alias = row.alias.trim();
  if (!alias || alias.length > ALIAS_MAX || /[\\/:]/.test(alias)) return `Use a name of 1 to ${ALIAS_MAX} characters without / \\ or :.`;
  const clash = draft.rows.find((other) => other.key !== key && other.alias.trim().toLowerCase() === alias.toLowerCase());
  return clash ? `Another folder is already called “${clash.alias.trim()}”.` : null;
}

export const writableCount = (draft: Pick<RootsDraft, "rows">): number => draft.rows.filter((row) => row.access === "read_write").length;

/** True when Save would change something. */
export function draftChanged(draft: RootsDraft): boolean {
  if (draft.rows.length !== draft.saved.length) return true;
  return draft.rows.some((row, index) => {
    const saved = draft.saved[index];
    return !saved || saved.key !== row.key || saved.alias !== row.alias.trim() || saved.access !== row.access;
  });
}

/** Why Save is unavailable, or null when it can save. */
export function saveBlocker(draft: RootsDraft): string | null {
  const invalid = draft.rows.filter((row) => row.problem).length;
  if (invalid) return invalid === 1 ? "Remove the folder that can’t be added." : `Remove the ${invalid} folders that can’t be added.`;
  if (draft.rows.length > PROJECT_ROOTS_MAX) return `A project can have up to ${PROJECT_ROOTS_MAX} additional folders.`;
  if (draft.rows.some((row) => aliasProblem(draft, row.key))) return "Give each folder a different name.";
  return null;
}

export function applyParams(draft: RootsDraft): ProjectsRootsApplyParams {
  return {
    project_id: draft.projectId,
    expected_revision: draft.revision,
    roots: draft.rows.map((row) => ({ id: row.id ?? null, path: row.path, alias: row.alias.trim() || null, access: row.access })),
  };
}

/** Put a rejected save's `data.problems` on their rows; the draft stays as the user left it. */
export function withIssues(draft: RootsDraft, issues: readonly RootIssue[] | null | undefined): RootsDraft {
  if (!issues?.length) return draft;
  const rows = draft.rows.map((row, index) => {
    const issue = issues.find((i) => i.index === index || (!!row.id && i.root_id === row.id));
    return issue ? { ...row, problem: issue.problem } : row;
  });
  return { ...draft, rows };
}

/** "3 folders · 2 writable", counting Main (always writable in local mode). */
export function scopeSummary(project: Pick<Project, "roots">): string {
  const roots = projectRoots(project);
  const folders = roots.length + 1;
  const writable = roots.filter((root) => root.access === "read_write").length + 1;
  return `${folders} ${folders === 1 ? "folder" : "folders"} · ${writable} writable`;
}

export const accessLabel = (access: RootAccess): string => (access === "read_write" ? "Read & write" : "Read-only");
export const ACCESS_HINT: Record<RootAccess, string> = {
  read_write: "Agents may edit files here.",
  read_only: "Agents may read files here but not change them.",
};
/** Shown next to plain folders: local edits there have no Git rollback. */
export const PLAIN_FOLDER_NOTE = "Not a Git repository: edits here can’t be rolled back from Koko.";

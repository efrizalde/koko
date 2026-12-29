// Clone a repository by its address into a new project (#461): copy and pure
// helpers shared by GPUIX and mobile. The daemon owns the clone, its folder
// checks and its failure classes; these only word what it reports.
import { cloneProgressLabel } from "./groups.ts";
import type { ProjectClone } from "./types.ts";
import { PROJECTS_CLONE_FEATURE } from "./types.ts";

export const CLONE_COPY = {
  menu: "Clone from address…",
  menuDetail: "Copy a repository onto this machine as a new project",
  title: "Clone a repository",
  address: "Repository address",
  addressPlaceholder: "https://github.com/org/repo",
  folder: "Folder",
  folderPlaceholder: "Beside your other projects",
  folderHelp: "Leave empty to use a folder named after the repository.",
  shallow: "Only the latest commit",
  shallowHelp: "Faster for a large repository. The full history can be fetched later with git.",
  start: "Clone",
  cancel: "Cancel clone",
  retry: "Try again",
  retryShallow: "Shallow clone",
  dismiss: "Dismiss",
  starting: "Starting…",
  done: (name: string) => `Added ${name}`,
} as const;

/** The daemon answers `projects.clone.*`; without it the clone entry stays hidden. */
export const supportsProjectClone = (features: readonly string[] | null | undefined): boolean =>
  (features ?? []).includes(PROJECTS_CLONE_FEATURE);

/** One line for a clone's state: live progress, its failure hint, or that it was added. */
export function cloneStatusLine(clone: Pick<ProjectClone, "status" | "progress" | "problem" | "name">): string {
  if (clone.status === "cloning") return cloneProgressLabel(clone.progress);
  if (clone.status === "done") return CLONE_COPY.done(clone.name);
  return clone.problem?.hint ?? clone.problem?.title ?? "The clone failed.";
}

/** A quick check before calling the daemon: something that looks like an address git takes. */
export function looksLikeRepositoryAddress(text: string): boolean {
  const value = text.trim();
  if (!value || /\s/.test(value) || value.startsWith("-") || value.includes("::")) return false;
  return /^(https?|ssh|git|file):\/\//.test(value) || /^[\w.-]+@[\w.-]+:/.test(value) || value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

/** Poll while any clone runs; settle once none does. */
export const CLONE_POLL_MS = 1000;
export const anyCloning = (clones: readonly Pick<ProjectClone, "status">[]): boolean => clones.some((clone) => clone.status === "cloning");

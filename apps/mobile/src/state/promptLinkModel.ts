// Pure decisions for the prompt link route (`app/prompt.tsx`), kept apart
// from React Native so the cold start and draft rules stay testable.
import {
  findPromptLinkProject,
  promptLinkRepoLabel,
  type PromptLinkProjectLike,
} from "../../../../packages/koko-client/src/promptLinks.ts";

export type PromptProjectLike = PromptLinkProjectLike;

/**
 * True while a named repo cannot be resolved yet. On a cold start the
 * connection gate lets the route in as soon as a machine answers, before
 * the first `projects.list` (and the spaces list that filters it) lands,
 * so resolving then would wrongly report the project as not added.
 * A link with no repo never waits.
 */
export function promptLinkWaits(
  repo: string | undefined,
  projectsLoaded: boolean,
  spacesSettled: boolean,
): boolean {
  return !!repo && (!projectsLoaded || !spacesSettled);
}

/**
 * The named repo among `projects`: a vendor URL by its origin, a plain
 * name or path by id, name, or path. Shared with desktop.
 */
export function findPromptProject<T extends PromptProjectLike>(
  projects: readonly T[],
  repo: string | undefined,
): T | undefined {
  return findPromptLinkProject(projects, repo);
}

/** A repo name short enough for one toast line. */
export function shortRepoName(repo: string, max = 40): string {
  return repo.length <= max ? repo : `${repo.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The one toast a prompt link may show, or null. The project sentence
 * comes first; a second toast would replace the first before it is read.
 */
export function promptLinkToast(
  missingRepo: string | undefined,
  removedInvisible: number,
): string | null {
  const parts: string[] = [];
  if (missingRepo)
    parts.push(`Project ${shortRepoName(promptLinkRepoLabel(missingRepo))} is not added here. Draft opened without it.`);
  if (removedInvisible)
    parts.push(
      `Removed ${removedInvisible} invisible character${removedInvisible === 1 ? "" : "s"} from the shared prompt.`,
    );
  return parts.length ? parts.join(" ") : null;
}

/**
 * The draft patch for landing on `project`, matching the project picker:
 * group choices from another project clear, the base branch clears, and
 * worktree comes back on when leaving free chat for a git project.
 * A quote held for the previous draft never carries into a linked one.
 * Landing on the project already chosen keeps its group choices.
 */
export function projectSwitchPatch(
  current: { projectId: string; worktree: boolean; isFreeChat: boolean },
  project: { id: string; supportsWorktree: boolean },
) {
  if (current.projectId === project.id) return { quotedFrom: null };
  return {
    groupProjectId: "",
    members: null,
    baseBranches: {} as Record<string, string>,
    projectId: project.id,
    baseBranch: "",
    worktree: project.supportsWorktree && (current.isFreeChat || current.worktree),
    quotedFrom: null,
  };
}

/**
 * The draft patch for a link provider, or null when the provider is not
 * a known native kind. Changing provider drops the old provider instance
 * and model: the instance returns to default and the model is the link
 * model or empty. Staying on the same provider keeps its instance.
 */
export function providerSwitchPatch(
  currentProvider: string,
  link: { provider?: string; model?: string },
  knownProviders: readonly string[],
) {
  if (!link.provider || !knownProviders.includes(link.provider)) return null;
  if (link.provider === currentProvider)
    return link.model ? { provider: link.provider, model: link.model } : { provider: link.provider };
  return { provider: link.provider, instance: "default", model: link.model ?? "" };
}

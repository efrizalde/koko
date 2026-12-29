// Pure decisions for the prompt link route (`app/prompt.tsx`), kept apart
// from React Native so the cold start and draft rules stay testable.
import {
  findPromptLinkProject,
  promptLinkRepoLabel,
  promptLinkRepoRemote,
  type PromptLinkProjectLike,
} from "../../../../packages/koko-client/src/promptLinks.ts";
import { clipGraphemesWithin } from "../../../../packages/koko-client/src/text.ts";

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

/**
 * The route params for a prompt link tapped inside the app, read from the
 * link as written. Routing through `app/prompt.tsx` gives the tap the
 * same repo, provider, and toast handling as a link opened from outside,
 * instead of a second opener that can drift. Only the named fields ride
 * along, from the query string alone: a fragment cannot inject params,
 * and a permission, branch, worktree, or send flag is dropped here just
 * as the parser drops it. The text stays raw so the route still counts
 * the invisible characters it removes.
 */
export function promptLinkRouteParams(href: string): Record<string, string> {
  let value = href.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1);
  const params: Record<string, string> = {};
  try {
    const query = new URL(value).searchParams;
    for (const name of ["text", "repo", "provider", "model", "pr"]) {
      const carried = query.get(name);
      if (carried !== null) params[name] = carried;
    }
  } catch { /* the caller only routes links the parser already accepted */ }
  return params;
}

/** A repo name short enough for one toast line, cut on a grapheme boundary so an emoji at the cut stays whole. */
export function shortRepoName(repo: string, max = 40): string {
  return clipGraphemesWithin(repo, max);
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
 * The clone address to offer for a missing repo, or undefined when the
 * link named only a plain project name or path. Built from the origin
 * reading, so a vendor pull request URL offers its repository and any
 * credential, query, or fragment riding in the link never reaches the
 * clone form. The form still shows the address for review: opening it
 * clones nothing.
 */
export function promptLinkCloneAddress(missingRepo: string | undefined): string | undefined {
  const remote = promptLinkRepoRemote(missingRepo);
  return remote ? `https://${remote}` : undefined;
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

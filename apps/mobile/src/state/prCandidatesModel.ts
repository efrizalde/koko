// Which checkouts can answer a pull request read, best first (#241). A pull request belongs to a
// repository, and the same repository can be checked out on several of the phone's machines. A read
// asks each candidate checkout on its own machine, in rank order, until one answers; the answering
// checkout then backs the sheet's actions and file pages. Loading is never gated on the paired
// computer's connection: a sleeping paired computer must not block a read another machine can serve.
// Pure: the hooks in `pulls.ts` and `PrLinkCard` supply the merged view and the calls.
import type { LogicalProject } from "../../../../packages/koko-client/src/machineMerge.ts";
import type { MachineSummary } from "../../../../packages/koko-client/src/machines.ts";
import type { MachineId, Project } from "../../../../packages/koko-client/src/types.ts";

/** `github.com/acme/app`, `git@github.com:acme/app.git` → `acme/app`. Null for anything else. */
export function repoSlug(remote: string | null | undefined): string | null {
  // Anchored at the host, like the client rule: a lookalike host
  // (notgithub.com) or a path that merely contains github.com is another
  // machine's repository, never this pull request's checkout. The SSH
  // host alias and an explicit port are the same repository: a checkout
  // cloned over SSH on port 443 reports ssh://git@ssh.github.com:443/...
  const clean = (remote ?? "").trim().replace(/\.git\/?$/i, "").replace(/\/$/, "");
  const match =
    /^(?:(?:(?:https?|ssh|git):\/\/)(?:[^/@\s]+@)?(?:www\.|ssh\.)?github\.com(?::\d+)?[/:]|[^/@\s]+@(?:ssh\.)?github\.com:|(?:www\.|ssh\.)?github\.com\/)([^/\s]+\/[^/\s]+)$/i.exec(
      clean,
    );
  return match ? match[1]!.toLowerCase() : null;
}

/** One checkout that may answer a pull request read. */
export interface PrCheckout {
  /** The machine that holds the checkout; absent only for the pre-boot fallback (route by project). */
  machineId?: MachineId;
  machineName?: string;
  /** The project id on that machine (ids are unique per machine, not across machines). */
  projectId: string;
  /** The group member the pull request is in, when already known. */
  repo?: string;
  /** A group checkout whose member for this repository still has to be resolved on its machine. */
  group?: boolean;
  /** The machine is not reachable; the checkout is a cached copy. */
  offline: boolean;
}

export interface PrRankInput {
  projects: readonly LogicalProject[];
  machines: readonly MachineSummary[];
  /** The thread the pull request was linked in, in its own machine's ids. */
  thread?: { machineId?: MachineId; projectId?: string };
  /** The checkout the person navigated from; it leads its reachability tier. */
  preferProjectId?: string;
}

function rank(input: PrRankInput, checkout: PrCheckout): number {
  const thread = input.thread;
  if (thread?.machineId && thread.projectId && checkout.machineId === thread.machineId && checkout.projectId === thread.projectId) return 0;
  if (thread?.machineId && checkout.machineId === thread.machineId) return 1;
  return checkout.offline ? 3 : 2;
}

/** Ranked best first: the thread's own project, the thread's machine, reachable, then cached. */
function ranked(input: PrRankInput, checkouts: PrCheckout[]): PrCheckout[] {
  const order = new Map(input.machines.map((machine, index) => [machine.machineId, index]));
  return checkouts
    .map((checkout, index) => ({ checkout, index }))
    .sort((a, b) => {
      const tier = rank(input, a.checkout) - rank(input, b.checkout);
      if (tier) return tier;
      const prefer = Number(b.checkout.projectId === input.preferProjectId) - Number(a.checkout.projectId === input.preferProjectId);
      if (prefer) return prefer;
      const machine = (order.get(a.checkout.machineId ?? "") ?? order.size) - (order.get(b.checkout.machineId ?? "") ?? order.size);
      return machine || a.index - b.index;
    })
    .map(({ checkout }) => checkout);
}

function checkoutOf(input: PrRankInput, instance: LogicalProject["instances"][number], extra: Partial<PrCheckout>): PrCheckout {
  return {
    machineId: instance.machineId,
    machineName: input.machines.find((machine) => machine.machineId === instance.machineId)?.name,
    projectId: instance.project.id,
    offline: instance.offline,
    ...extra,
  };
}

/** Every known checkout of the repository `slug`, ranked. Group checkouts carry `group` until their member resolves. */
export function prCandidates(input: PrRankInput & { slug: string }): PrCheckout[] {
  const checkouts: PrCheckout[] = [];
  for (const logical of input.projects) {
    for (const instance of logical.instances) {
      const project = instance.project;
      if (project.kind === "group") {
        const identities = [project.repo, ...(project.repos ?? [])];
        if (identities.some((identity) => repoSlug(identity?.remote) === input.slug)) checkouts.push(checkoutOf(input, instance, { group: true }));
      } else if (repoSlug(project.repo?.remote) === input.slug) {
        checkouts.push(checkoutOf(input, instance, {}));
      }
    }
  }
  return ranked(input, checkouts);
}

/**
 * Every checkout of the logical project that holds `projectId` (the sheet's read: the repository is
 * the project's own, so no slug is needed). Falls back to the named project alone when the merged
 * view does not list it yet, so the read still runs instead of waiting for a connection.
 */
export function prProjectCandidates(input: PrRankInput & { projectId: string; repo?: string }): PrCheckout[] {
  const logical = input.projects.find((candidate) => candidate.instances.some((instance) => instance.project.id === input.projectId));
  if (!logical) return [{ projectId: input.projectId, ...(input.repo ? { repo: input.repo } : {}), offline: false }];
  const checkouts = logical.instances.map((instance) =>
    checkoutOf(input, instance, {
      ...(input.repo ? { repo: input.repo } : {}),
      ...(instance.project.kind === "group" && !input.repo ? { group: true } : {}),
    }),
  );
  return ranked({ ...input, preferProjectId: input.preferProjectId ?? input.projectId }, checkouts);
}

/**
 * Ask each candidate in order until one answers; later candidates are never asked after an answer.
 * When every candidate fails, the thrown error is the highest-ranked one that is not an offline
 * failure (a reachable machine's setup problem is the actionable one), else the first failure.
 */
export async function readFromCandidates<T>(
  candidates: readonly PrCheckout[],
  attempt: (candidate: PrCheckout) => Promise<T>,
  offlineLike: (error: unknown) => boolean,
): Promise<{ value: T; candidate: PrCheckout }> {
  const failures: { candidate: PrCheckout; error: unknown }[] = [];
  for (const candidate of candidates) {
    try {
      return { value: await attempt(candidate), candidate };
    } catch (error) {
      failures.push({ candidate, error });
    }
  }
  const chosen = failures.find((failure) => !offlineLike(failure.error)) ?? failures[0];
  throw chosen ? chosen.error : new Error("No checkout of this repository is known yet.");
}

/**
 * What a reconnect looks like to a failed read: the merged view's version, the primary connection's
 * status, and which candidates are reachable. A failed read retries once when this changes.
 */
export function connectivitySignature(version: number, status: string, candidates: readonly PrCheckout[]): string {
  return `${version}:${status}:${candidates.map((candidate) => `${candidate.machineId ?? ""}${candidate.offline ? "!" : ""}`).join(",")}`;
}

/** The project a sheet header names before any read answers: the repository slug, else the project name. */
export function prRepositoryLabel(project: Pick<Project, "name" | "repo" | "kind" | "members"> | undefined, repo?: string): string {
  if (repo && project?.kind === "group") {
    const member = project.members?.find((candidate) => candidate.path === repo);
    return member ? `${project.name} / ${member.name}` : project.name;
  }
  return repoSlug(project?.repo?.remote) ?? project?.name ?? "Pull request";
}

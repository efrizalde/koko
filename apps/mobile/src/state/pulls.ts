// Pull requests on the phone (parity P1-2): one pull request's detail, its paged comments and
// checks, and the review draft. The draft rules (head binding, repair prompt) are the shared
// ones in `packages/koko-client/src/prReview.ts`; drafts live for the app session, keyed by
// computer, project and number, so leaving the screen never loses a half-written review.
//
// Reads ask the best checkout of the repository first (#241): the thread's own project, the same
// repository on the thread's machine, other reachable machines, then cached ones, each on its own
// machine until one answers. The answering checkout backs the actions and file pages. Loading is
// never gated on the paired computer's connection; after a failed read, a reconnect retries once.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  afterReviewSubmission,
  assertReviewDraftHead,
  bindReviewDraft,
  emptyReviewDraft,
  repairReviewPrompt,
  toggleReviewFinding,
  type ReviewDraft,
} from "../../../../packages/koko-client/src/prReview";
import { problemOf } from "../../../../packages/koko-client/src/problem";
import { linkedRepairThread, parsePrLink } from "../../../../packages/koko-client/src/pullRequests";
import { OfflineError } from "../../../../packages/koko-client/src/machines";
import type { MachineId } from "../../../../packages/koko-client/src/types";
import type { MergeMethod, PrActionKind, PrDetailResult, PrPageKind, PrPageResult, PrReviewEntry } from "./protocol";
import { connectivitySignature, prProjectCandidates, readFromCandidates, type PrCheckout } from "./prCandidatesModel";
import { invalidatePrCardRead, prCardKey } from "./prLinkCardModel";
import { activeEnvironment, machineHub, problemFor, refresh, rpc, useApp, useMachineView } from "./runtime";
import { useLists } from "./useLists";
import type { ProblemModel } from "./problems";

const drafts = new Map<string, ReviewDraft>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
/** `repo`: the member repository of a group project the pull request is in (a `PullRequest.repo`). */
const draftKey = (projectId: string, number: number, repo?: string) =>
  `${activeEnvironment()?.id ?? ""}:${projectId}${repo ? `/${repo}` : ""}:${number}`;
const NO_MEMBER_CHECKOUT = "A pull request of a group project can't be checked out into a conversation yet. Open that repository as its own project.";
function saveDraft(key: string, draft: ReviewDraft) {
  drafts.set(key, draft);
  if (drafts.size > 50) drafts.delete(drafts.keys().next().value!);
  listeners.forEach((fn) => fn());
}
const EMPTY = emptyReviewDraft();

/** The checkout a read or action runs on: a project on its own machine. */
export interface PrTarget {
  projectId: string;
  machineId?: MachineId;
  repo?: string;
}

const offlineLike = (error: unknown) => error instanceof OfflineError || problemOf(error)?.kind === "offline";

/**
 * One pull request, read from the best-ranked checkout of its project. `threadId` names the thread
 * the pull request was linked in, so its own machine leads the ranking. The returned `target` is
 * the answering checkout once a read succeeds (the navigated project before that); `attempt` counts
 * read attempts so the file pages refetch after a reconnect retry.
 */
export function usePullRequest(projectId: string, number: number, repo?: string, threadId?: string) {
  const app = useApp();
  const view = useMachineView();
  const lists = useLists(null);
  const key = draftKey(projectId, number, repo);
  const draft = useSyncExternalStore(subscribe, () => drafts.get(key) ?? EMPTY);
  const [detail, setDetail] = useState<PrDetailResult | null>(null);
  const [error, setError] = useState<ProblemModel | "">("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [answering, setAnswering] = useState<PrCheckout | null>(null);
  const [busy, setBusy] = useState<PrActionKind | "repair" | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const candidates = useMemo(() => {
    const owner = threadId ? lists.ownerOf(threadId) : undefined;
    return prProjectCandidates({
      projects: view.projects,
      machines: view.machines,
      projectId,
      repo,
      ...(owner ? { thread: { machineId: owner.machineId, projectId: owner.thread.project_id } } : {}),
    });
    // `lists` is rebuilt from the view; the owner only changes with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, projectId, repo, threadId]);
  const signature = connectivitySignature(view.version, app.status, candidates);
  const failedAt = useRef<{ signature: string; revision: number } | null>(null);
  const loadedRevision = useRef(-1);
  const seq = useRef(0);

  useEffect(() => {
    if (!projectId || !number) return;
    // A loaded pull request stays loaded across reconnects; a failed read retries once per reconnect.
    if (loadedRevision.current === revision) return;
    if (failedAt.current && failedAt.current.revision === revision && failedAt.current.signature === signature) return;
    const mine = ++seq.current;
    setLoading(true);
    let blamed: PrCheckout | undefined;
    let blamedError: unknown;
    const attemptOne = async (candidate: PrCheckout) => {
      try {
        return await rpc("github.pr.detail", { project_id: candidate.projectId, number, ...(candidate.repo ? { repo: candidate.repo } : {}) }, candidate.machineId);
      } catch (e) {
        // Name the machine whose problem the sheet will show: the first reachable failure, else the best-ranked.
        if (!blamed || (offlineLike(blamedError) && !offlineLike(e))) {
          blamed = candidate;
          blamedError = e;
        }
        throw e;
      }
    };
    void readFromCandidates(candidates, attemptOne, offlineLike)
      .then(({ value, candidate }) => {
        if (seq.current !== mine) return;
        loadedRevision.current = revision;
        failedAt.current = null;
        setAnswering({ ...candidate, repo: candidate.repo ?? value.pull_request.repo });
        setDetail(value);
        setError("");
      })
      .catch((e) => {
        if (seq.current !== mine) return;
        failedAt.current = { signature, revision };
        setError(problemFor(e, { action: "load this pull request", goal: "load pull requests" }, { pr: true, machineId: blamed?.machineId, params: { project_id: blamed?.projectId ?? projectId } }));
      })
      .finally(() => {
        if (seq.current !== mine) return;
        setLoading(false);
        setAttempt((n) => n + 1);
      });
    return () => {
      seq.current++;
    };
  }, [projectId, number, repo, revision, signature, candidates]);
  const reload = useCallback(() => setRevision((n) => n + 1), []);
  const update = (patch: Partial<ReviewDraft>) =>
    saveDraft(key, bindReviewDraft(drafts.get(key) ?? EMPTY, patch, detail?.head_sha ?? null));
  const toggleFinding = (id: string, entry: PrReviewEntry) => {
    const current = drafts.get(key) ?? EMPTY;
    const next = toggleReviewFinding(current, id, entry);
    if (next === current) throw new Error("Select at most 100 comments for one repair.");
    saveDraft(key, next);
  };
  const linked = linkedRepairThread(app.threads, projectId, detail?.pull_request.head, draft.threadId);
  /** The answering checkout backs every action and page; before an answer, the navigated project. */
  const target: PrTarget = answering
    ? { projectId: answering.projectId, machineId: answering.machineId, ...(answering.repo ? { repo: answering.repo } : {}) }
    : { projectId, ...(repo ? { repo } : {}) };
  const member = target.repo ? { repo: target.repo } : {};

  /** Review, comment, close, merge, ready for review: throws a message that says what to do next. */
  async function act(action: PrActionKind, threadId?: string, mergeMethod?: MergeMethod) {
    if (!detail) throw new Error("Refresh this pull request, then try again.");
    const submitted = drafts.get(key) ?? EMPTY;
    const review = action === "comment" || action === "approve" || action === "request_changes";
    if (review) assertReviewDraftHead(submitted, detail.head_sha);
    setBusy(action);
    try {
      await rpc(
        "github.pr.action",
        {
          project_id: target.projectId,
          number,
          action,
          head_sha: detail.head_sha,
          body: review ? submitted.body : "",
          inline_comments: [],
          ...(threadId ? { thread_id: threadId } : {}),
          ...(mergeMethod ? { merge_method: mergeMethod } : {}),
          ...member,
        },
        target.machineId,
      );
      if (review) saveDraft(key, afterReviewSubmission(drafts.get(key) ?? EMPTY, submitted));
      // The in-thread card kept its first read; drop it so it settles to merged or ready.
      if (action === "merge" || action === "mark_ready") {
        const link = parsePrLink(detail.pull_request.url);
        if (link) invalidatePrCardRead(prCardKey(link.slug, link.number));
      }
      if (alive.current) reload();
    } finally {
      if (alive.current) setBusy(null);
    }
  }

  /** A worktree conversation for checkout or repair: the chosen one, or a new one with the computer's defaults. */
  async function conversation(choice: string | "new"): Promise<string> {
    if (choice !== "new") return choice;
    // The answering checkout's machine makes the conversation, with its own defaults: the paired computer may be away (#245).
    const owner = target.machineId ?? machineHub().routeFor({ project_id: target.projectId });
    const settings = await rpc("settings.get", {}, owner);
    const created = await rpc(
      "threads.create",
      {
        project_id: target.projectId,
        provider: { kind: settings.default_provider, instance: "default" },
        permission_mode: settings.default_permission_mode,
        use_worktree: true,
      },
      owner,
    );
    await refresh(owner);
    return created.id;
  }

  /** Check the pull request out into a worktree conversation. Resolves to that conversation. */
  async function checkout(choice: string | "new") {
    if (!detail) throw new Error("Refresh this pull request, then try again.");
    if (repo) throw new Error(NO_MEMBER_CHECKOUT);
    setBusy("checkout");
    try {
      const conversationId = await conversation(choice);
      await rpc(
        "github.pr.action",
        {
          project_id: target.projectId,
          number,
          action: "checkout",
          thread_id: conversationId,
          head_sha: detail.head_sha,
        },
        target.machineId,
      );
      await refresh(target.machineId);
      return conversationId;
    } finally {
      if (alive.current) setBusy(null);
    }
  }

  /** Send the selected comments to an agent that repairs the branch. Resolves to its conversation. */
  async function repair(choice: string | "new") {
    if (!detail) throw new Error("Refresh this pull request, then try again.");
    if (repo) throw new Error(NO_MEMBER_CHECKOUT);
    const current = drafts.get(key) ?? EMPTY;
    assertReviewDraftHead(current, detail.head_sha);
    const prompt = repairReviewPrompt(number, detail.pull_request.title, detail.pull_request.url, detail.head_sha, current);
    setBusy("repair");
    try {
      const reuse = current.threadId && current.threadId !== "new" ? current.threadId : null;
      const conversationId = reuse ?? (await conversation(choice));
      // Keep the identity before checkout, so a retry never creates a second repair conversation.
      saveDraft(key, { ...(drafts.get(key) ?? EMPTY), threadId: conversationId });
      await rpc(
        "github.pr.action",
        {
          project_id: target.projectId,
          number,
          action: "checkout",
          thread_id: conversationId,
          head_sha: detail.head_sha,
          for_repair: true,
        },
        target.machineId,
      );
      await rpc("threads.send", { thread_id: conversationId, message: { parts: [{ type: "text", text: prompt }] } });
      saveDraft(key, { ...(drafts.get(key) ?? EMPTY), selected: [], findings: {} });
      await refresh(target.machineId);
      return conversationId;
    } finally {
      if (alive.current) setBusy(null);
    }
  }

  return { detail, error, loading, revision, attempt, target, reload, draft, update, toggleFinding, linked, busy, act, checkout, repair };
}

/** One page of comments, reviews or checks, read from the answering checkout. Stale replies never replace a newer page. */
export function usePrPage(target: PrTarget, number: number, kind: PrPageKind, attempt: number, head?: string) {
  const [state, setState] = useState<{ key: string; data?: PrPageResult; error?: ProblemModel } | null>(null);
  const key = `${target.projectId}${target.repo ? `/${target.repo}` : ""}:${number}:${kind}:${attempt}:${head}`;
  useEffect(() => {
    if (!head || !target.projectId) return;
    let canceled = false;
    void rpc("github.pr.page", { project_id: target.projectId, number, kind, page: 1, ...(target.repo ? { repo: target.repo } : {}) }, target.machineId).then(
      (data) => !canceled && setState({ key, data }),
      (e) => !canceled && setState({ key, error: problemFor(e, "load the conversation", { pr: true, machineId: target.machineId, params: { project_id: target.projectId } }) }),
    );
    return () => {
      canceled = true;
    };
    // `target` is rebuilt per render; its fields are in the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return { data: state?.key === key ? state.data : undefined, error: state?.key === key ? state.error : undefined };
}

/** The draft for a pull request without loading it (the review and send sheets). */
export function usePrDraft(projectId: string, number: number, repo?: string) {
  const key = draftKey(projectId, number, repo);
  return useSyncExternalStore(subscribe, () => drafts.get(key) ?? EMPTY);
}

// Landing a pull request from the phone (#438): Merge or Ready for review, read from the same assessment the desktop
// verdict card uses (`assessPullRequest`), so the phone never offers an action the desktop would not. Pure, so the rules are
// tested alone. The daemon merges only at the head this page read (`--match-head-commit`, or the REST `sha`), so a branch
// that moved since is refused rather than merged unseen.
import { assessPullRequest, type AssessInput } from "../../../../packages/koko-client/src/pullRequests";
import type { MergeMethod } from "../../../../packages/koko-client/src/types";

export type LandAction =
  | { kind: "merge"; method: MergeMethod; label: string; others: { method: MergeMethod; label: string }[] }
  | { kind: "ready"; label: string };

const METHOD_WORDS: Record<MergeMethod, string> = { squash: "Squash and merge", merge: "Merge commit", rebase: "Rebase and merge" };

/** The one action the page offers, or none: no disabled button that needs explaining. "Merge anyway" stays on the desktop. */
export function landAction(detail: AssessInput & { head_sha?: string }): LandAction | null {
  const assessment = assessPullRequest(detail);
  const primary = assessment.primary;
  // No viewer, no offer: the assessment reads a missing viewer as permission
  // and a missing method list as squash, which is fine for a verdict but not
  // evidence this account may land it. The phone offers only what the host
  // said this viewer may do, by a method the host said is allowed.
  const viewer = detail.viewer;
  if (primary.kind === "ready_for_review") {
    return viewer?.can_mark_ready === true ? { kind: "ready", label: "Ready for review" } : null;
  }
  // No reviewed head, no merge offer: the confirm must name the SHA the daemon will enforce.
  if (
    primary.kind !== "merge" || !primary.method || !detail.head_sha?.trim() ||
    viewer?.can_merge !== true || !viewer.merge_methods?.includes(primary.method)
  ) return null;
  const others = assessment.menu
    .filter((item) => item.kind === "merge" && !item.destructive && item.method && item.method !== primary.method && viewer.merge_methods.includes(item.method))
    .map((item) => ({ method: item.method!, label: METHOD_WORDS[item.method!] }));
  return { kind: "merge", method: primary.method, label: METHOD_WORDS[primary.method], others };
}

/** The confirm names the exact landing: which change, at which head, into which branch, how. */
export function mergeConfirm(number: number, head: string, base: string, method: MergeMethod): { title: string; message: string; confirm: string } {
  const how = method === "squash" ? "Squashes its commits into one" : method === "rebase" ? "Rebases its commits onto" : "Adds a merge commit to";
  const onto = method === "squash" ? ` on ${base}` : ` ${base}`;
  return {
    title: `Merge #${number} into ${base}?`,
    message: `${how}${onto}, at the head you reviewed (${head.slice(0, 7)}). If the branch moved since, nothing merges and the page reloads.`,
    confirm: METHOD_WORDS[method],
  };
}

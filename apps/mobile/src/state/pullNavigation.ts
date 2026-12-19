// Which pull request page is on top, so tapping its badge or row again
// updates that page instead of stacking a duplicate (#776). The pull
// screen registers itself while focused; a sheet over it blurs it, so
// opening the same pull request from the sheet still pushes normally,
// and a page further down the stack is not focused, so it pushes too.
// Pure apart from the one focused-page slot, so the decision is tested
// alone.

export interface PullPageIdentity {
  projectId: string;
  /** Repository within a group project; absent for a single-repository project. */
  repo?: string;
  number: number;
}

/** Identity is the whole page, never just the number: the same number in another project or repository is a different pull request. */
export function pullPageKey({ projectId, repo, number }: PullPageIdentity): string {
  return `${projectId}\n${repo ?? ""}\n${number}`;
}

let focused: { key: string; token: number } | null = null;
let nextToken = 0;

/**
 * Mark this pull request page as the focused one. Returns the blur
 * cleanup; a stale cleanup from a page that already lost focus to a
 * newer registration clears nothing.
 */
export function registerFocusedPullPage(identity: PullPageIdentity): () => void {
  const token = ++nextToken;
  focused = { key: pullPageKey(identity), token };
  return () => {
    if (focused?.token === token) focused = null;
  };
}

/** Push a new page, unless this exact pull request is already the focused page. */
export function shouldPushPullPage(identity: PullPageIdentity): boolean {
  return focused?.key !== pullPageKey(identity);
}

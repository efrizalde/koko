// The base-branch list on the setup screen: loading, loaded, and failed are
// three different answers, and only a loaded empty list may say so. The
// generation and project guard drops a late result for a project already left.
export type BranchLoadStatus = "loading" | "ready" | "failed";

export interface BranchDefaults {
  current?: string | null;
  remembered?: string | null;
}

export interface BranchListState<B> {
  status: BranchLoadStatus;
  branches: B[];
  defaults: BranchDefaults;
  projectId: string;
  generation: number;
}

export function createBranchListState<B>(projectId: string): BranchListState<B> {
  return { status: "loading", branches: [], defaults: {}, projectId, generation: 0 };
}

/**
 * Start a read, clearing the previous list and failure. A second start for the
 * same project while one is already loading does not stack another read.
 */
export function beginBranchRead<B>(
  state: BranchListState<B>,
  projectId: string,
): { state: BranchListState<B>; started: boolean } {
  if (state.projectId === projectId && state.status === "loading" && state.generation > 0)
    return { state, started: false };
  return {
    state: {
      status: "loading",
      branches: [],
      defaults: {},
      projectId,
      generation: state.generation + 1,
    },
    started: true,
  };
}

function isCurrent<B>(state: BranchListState<B>, generation: number, projectId: string): boolean {
  return state.generation === generation && state.projectId === projectId;
}

export function applyBranchReadSuccess<B>(
  state: BranchListState<B>,
  generation: number,
  projectId: string,
  branches: B[],
  defaults: BranchDefaults,
): BranchListState<B> {
  if (!isCurrent(state, generation, projectId)) return state;
  return { ...state, status: "ready", branches, defaults };
}

export function applyBranchReadFailure<B>(
  state: BranchListState<B>,
  generation: number,
  projectId: string,
): BranchListState<B> {
  if (!isCurrent(state, generation, projectId)) return state;
  return { ...state, status: "failed", branches: [], defaults: {} };
}

/** The one quiet status row under the current branch choice, if any. */
export function branchSectionView<B>(state: BranchListState<B>): {
  label: string | null;
  retry: boolean;
} {
  if (state.status === "loading") return { label: "Loading branches…", retry: false };
  if (state.status === "failed") return { label: "Could not load branches.", retry: true };
  if (!state.branches.length) return { label: "No other branches to pick.", retry: false };
  return { label: null, retry: false };
}

/** Reopening the section after a failure starts a clean read. */
export function shouldReloadBranchesOnOpen<B>(state: BranchListState<B>): boolean {
  return state.status === "failed";
}

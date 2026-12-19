import { router } from "expo-router";
import { shouldPushPullPage } from "../state/pullNavigation";

/**
 * Open a pull request page without stacking a duplicate of the page
 * already on top (#776): in the tablet split layout the sidebar and
 * thread stay tappable beside the detail column, so the same badge or
 * row can be tapped again. That tap updates the open page in place;
 * from a sheet over it, or when it sits further down the stack, the
 * page is not focused and this pushes normally.
 */
export function openPullPage(params: {
  projectId: string;
  number: number;
  repo?: string;
  threadId?: string;
}): void {
  const { projectId, number, repo, threadId } = params;
  if (!shouldPushPullPage({ projectId, repo, number })) {
    // Already looking at it: keep the page, refresh which thread it
    // belongs to when the tap named one.
    if (threadId) router.setParams({ threadId });
    return;
  }
  router.push({
    pathname: "/pull",
    params: {
      projectId,
      number: String(number),
      ...(repo ? { repo } : {}),
      ...(threadId ? { threadId } : {}),
    },
  });
}

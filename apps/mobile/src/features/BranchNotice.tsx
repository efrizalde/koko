// The branch-resume notice (#199): a quiet strip above the composer when a
// settled local thread last ran on a different branch than its machine's
// checkout is on now, naming both and what sending does. It never blocks
// sending; the send records the current branch and the notice clears. The
// checkout's branch is read from the thread's machine through
// `git.branches`, cached briefly per project and refreshed when the app
// becomes active again and on a slow tick while settled, never on a
// keystroke and never during a running turn.
import { useEffect, useState } from "react";
import { AppState, View } from "react-native";
import {
  branchMismatch,
  branchNoticeEligible,
  branchNoticeText,
} from "../../../../packages/koko-client/src/branchNotice";
import { isFreeChatProject, type Thread } from "../state/protocol";
import { rpc } from "../state/runtime";
import { Icon, T } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";

const CACHE_MS = 5_000;
const REFRESH_MS = 15_000;
const cache = new Map<string, { branch: string | null; at: number }>();
const inflight = new Map<string, Promise<string | null>>();

function readCurrentBranch(projectId: string, force: boolean): Promise<string | null> {
  const hit = cache.get(projectId);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.branch);
  const pending = inflight.get(projectId);
  if (pending) return pending;
  const read = rpc("git.branches", { project_id: projectId })
    .then((result) => result.current ?? null)
    .catch(() => hit?.branch ?? null)
    .then((branch) => {
      cache.set(projectId, { branch, at: Date.now() });
      inflight.delete(projectId);
      return branch;
    });
  inflight.set(projectId, read);
  return read;
}

export function BranchNotice({ thread }: { thread?: Thread | null }) {
  const { colors } = useTheme();
  const eligible = !!thread && !isFreeChatProject(thread.project_id) && branchNoticeEligible(thread);
  const [current, setCurrent] = useState<string | null>(null);

  useEffect(() => {
    if (!eligible || !thread) return;
    let live = true;
    const refresh = (force: boolean) => {
      void readCurrentBranch(thread.project_id, force).then((branch) => {
        if (live) setCurrent(branch);
      });
    };
    refresh(false);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh(true);
    });
    const tick = setInterval(() => {
      if (AppState.currentState === "active") refresh(true);
    }, REFRESH_MS);
    return () => {
      live = false;
      subscription.remove();
      clearInterval(tick);
    };
    // Re-read when the thread, its recorded branch, or its settled state
    // changes, plus the app-active and tick refreshes above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligible, thread?.id, thread?.branch, thread?.project_id]);

  const mismatch = eligible && thread ? branchMismatch(thread, current) : null;
  if (!mismatch) return null;
  const text = branchNoticeText(mismatch);
  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      accessibilityLabel={text}
      style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32, paddingHorizontal: 4 }}
    >
      <Icon name="arrow.triangle.branch" size={14} color={colors.secondary} />
      <T variant="footnote" tone="secondary" numberOfLines={2} style={{ flex: 1 }}>
        {`Last ran on ${mismatch.threadBranch} → now on ${mismatch.currentBranch}. Sending resumes it on ${mismatch.currentBranch}.`}
      </T>
    </View>
  );
}

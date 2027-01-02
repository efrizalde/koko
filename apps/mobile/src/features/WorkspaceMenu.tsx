// The thread's "…" menu (ux-thread H5/M7, user decision: it stays a menu). At most
// eight rows: a summary of where the thread works (branch · computer · +n −m), the git
// actions, Files and Terminal, a Thread ▸ submenu for the rarer pages, and worktree
// cleanup. Every action says what it did with a toast. Themed menu with a scrim on
// both platforms (an in-page "…" has no native tap menu without a bar button).
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import { groupFilesByRepo, includedMembers, prButtonLabel } from "../../../../packages/koko-client/src/groups";
import { shortBranch } from "../../../../packages/koko-client/src/delegations";
import { gitStatusRefreshes } from "../../../../packages/koko-client/src/gitStatusRefresh";
import { gitStatusMissKey, gitStatusMisses } from "../../../../packages/koko-client/src/negativeCache";
import { useMenuSurface, type MenuItem } from "../ui/ActionMenu";
import { measureTrigger } from "../ui/measure";
import { openAgents } from "./AgentsSheet";
import { openSwarm } from "./SwarmBoard";
import { useSwarm } from "../state/useSwarm";
import { openPullPage } from "./openPull";
import { openPullLinkWithToast } from "./pullLinkOpen";
import { Alert, confirm } from "../ui/Alert";
import { showToast } from "../ui/Toast";
import { IconButton } from "../ui/primitives";
import { radius, useTheme } from "../ui/theme";
import type { Diff, GitStatus, Thread } from "../state/protocol";
import { activeEnvironment, errorText, refresh, rpc, threadMachine, useApp, useThreadConnection, useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { goalSupported, openThreadGoal } from "./ThreadGoal";
import type { PhoneContext } from "../state/problems";
import { failedToast } from "../ui/failedToast";
import { type InspectorTab, useLayout } from "../state/layout";
import { prPlan, repoPullRows } from "../state/groups";
import { useLists } from "../state/useLists";
import { sideChatRefusal } from "../state/sideChatModel";
import { pinThread, useThreadMachineItems } from "./threadActions";
import { openSideChat } from "./sideChatActions";

// Tabs that have a live inspector pane on wide layouts, so the menu reveals them
// in the dock instead of pushing a full-screen route.
const INSPECTOR_TAB: Record<string, InspectorTab> = {
  Changes: "changes",
  Files: "files",
  Terminal: "terminal",
  Preview: "preview",
  Notes: "notes",
};

const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const selectGoal = (state: ThreadState) => state.goal ?? null;

/** `+14,878 −539`; the minus is U+2212 like every diffstat. */
export function diffLabel(adds: number, dels: number) {
  return `+${grouped(adds)} −${grouped(dels)}`;
}

/** Git state behind the menu. Reloads when the thread settles, so the menu opens instantly. */
function useWorkspaceState(thread?: Thread | null) {
  // Git state comes from the thread's own machine, and reloads when that machine answers (#245).
  const live = useThreadConnection(thread?.id).open;
  const [git, setGit] = useState<GitStatus>();
  const [diff, setDiff] = useState<Diff>();
  const threadId = thread?.id;
  const settled = thread?.status !== "running" && thread?.status !== "awaiting-approval";
  // Overlapping reloads commit by latest success, not latest start (#1072).
  useEffect(() => {
    if (!threadId) return;
    return gitStatusRefreshes.subscribe<{ git: GitStatus; diff: Diff }>(`workspace:${threadId}`, (snapshot) => {
      setGit(snapshot.git);
      setDiff(snapshot.diff);
    });
  }, [threadId]);
  const reload = useCallback(async () => {
    if (!threadId) return;
    const result = await gitStatusRefreshes.refresh(
      `workspace:${threadId}`,
      async () => {
        const [git, diff] = await Promise.all([
          // A deleted working folder answers the same until it is restored (#479): remembered for a short window.
          gitStatusMisses.read(
            activeEnvironment()?.id ?? "local",
            gitStatusMissKey(threadMachine(threadId) ?? "local", threadId),
            () => rpc("git.status", { thread_id: threadId }),
          ),
          rpc("threads.diff", { thread_id: threadId }),
        ]);
        return { git, diff };
      },
      () => {},
    );
    if ("error" in result) throw result.error;
  }, [threadId]);
  useEffect(() => {
    setGit(undefined);
    setDiff(undefined);
  }, [threadId]);
  useEffect(() => {
    if (live && settled) void reload().catch(() => {});
  }, [reload, settled, live]);
  return { git, diff, reload };
}

export function WorkspaceMenu({ thread }: { thread?: Thread | null }) {
  const { colors } = useTheme();
  const { wide, openInspector } = useLayout();
  const { git, diff, reload } = useWorkspaceState(thread);
  const menu = useMenuSurface();
  const anchor = useRef<View>(null);
  const threadId = thread?.id;
  const goal = useThreadValue(threadId ?? "", selectGoal);
  const machineMoves = useThreadMachineItems(thread);
  const connection = useThreadConnection(threadId);
  // Every machine's projects: the thread's own project id may be another machine's checkout (#245).
  const lists = useLists(null);
  const projectLabel = thread ? lists.projectLabelOf(thread) : undefined;
  const swarmState = useSwarm(thread, { active: thread?.provider.kind === "antigravity" });

  function navigate(tab: string) {
    const inspectorTab = INSPECTOR_TAB[tab];
    if (wide && inspectorTab) openInspector(inspectorTab);
    else if (tab === "Preview") router.push({ pathname: "/preview", params: { threadId } });
    else router.push({ pathname: "/workspace", params: { threadId, tab } });
  }
  async function run(action: () => Promise<unknown>, done: string, failed: string | PhoneContext) {
    try {
      await action();
      showToast(done);
      await Promise.all([reload(), refresh(threadMachine(threadId))]);
    } catch (e) {
      failedToast(e, failed, { params: { thread_id: threadId }, retry: () => void run(action, done, failed) });
    }
  }

  const adds = diff?.files.reduce((n, f) => n + f.additions, 0) ?? 0;
  const dels = diff?.files.reduce((n, f) => n + f.deletions, 0) ?? 0;
  const changes = diff ? (diff.files.length ? diffLabel(adds, dels) : "No changes") : undefined;
  const repos = (git?.repos ?? []).filter((repo) => repo.included);
  const group = repos.length > 0;
  const changed = new Set(
    diff && thread?.members?.length
      ? groupFilesByRepo(diff, includedMembers(thread.members)).filter((g) => g.files.length).map((g) => g.repo.path)
      : (diff?.repos ?? []).filter((repo) => repo.files > 0).map((repo) => repo.repo),
  );
  const pulls = repoPullRows(repos);
  const plan = prPlan(repos, changed);
  const remote = git?.remote_url?.replace(/^git@([^:]+):/, "https://$1/").replace(/\.git$/, "");
  // The summary names the machine the thread runs on, not the computer the phone is at (#245).
  const computer = thread?.worktree ? "Worktree" : connection.name || "Local";
  const branch = group ? null : (git?.branch ?? thread?.worktree?.branch ?? null);
  const dirty = group ? repos.some((repo) => repo.dirty_files > 0) : !!git?.dirty_files;

  function commit() {
    confirm({
      title: "Commit changes?",
      message: "Commits every current change in this workspace with a generated message.",
      confirm: "Commit",
      destructive: false,
      onConfirm: () => void run(() => rpc("git.commit", { thread_id: threadId! }), "Changes committed", "commit your changes"),
    });
  }
  function createPr() {
    confirm({
      title: "Create pull request?",
      message: "Commits current changes, pushes this branch and opens a pull request on GitHub.",
      confirm: "Create",
      destructive: false,
      onConfirm: () =>
        void (async () => {
          try {
            const pr = await rpc("github.pr.create", { thread_id: threadId!, commit_first: true });
            showToast(`Opened pull request #${pr.number}`, { title: "View", onPress: () => void openPullLinkWithToast(pr.url, (target) => Linking.openURL(target), showToast) });
            await Promise.all([reload(), refresh(threadMachine(threadId))]);
          } catch (e) {
            failedToast(e, { action: "open the pull request", goal: "open a pull request" }, { params: { thread_id: threadId } });
          }
        })(),
    });
  }
  function createGroupPrs(count: number) {
    confirm({
      title: `${prButtonLabel(count)}?`,
      message: "Commits current changes, pushes each repository's branch and opens a linked pull request in each.",
      confirm: "Create",
      destructive: false,
      onConfirm: () =>
        void run(() => rpc("github.pr.create_group", { thread_id: threadId!, commit_first: true }), "Pull requests opened", { action: "open the pull requests", goal: "open pull requests" }),
    });
  }
  async function removeWorktree() {
    try {
      const info = await rpc("threads.worktree.inspect", { thread_id: threadId! });
      if (!info.exists) {
        showToast("This worktree was already removed");
        return;
      }
      if (!info.eligible) {
        Alert.alert("This worktree can't be removed yet", info.blockers.join("\n") || "Commit or discard its changes first.");
        return;
      }
      confirm({
        title: "Remove this worktree?",
        message: `Deletes ${info.path}.${info.merged ? ` Its branch ${info.branch} is merged and is deleted too.` : ` The branch ${info.branch} stays.`}${info.merged_explanation ? ` ${info.merged_explanation}` : ""}`,
        confirm: "Remove",
        onConfirm: () =>
          void run(
            () => rpc("threads.worktree.remove", { thread_id: threadId!, delete_branch: info.merged }),
            "Worktree removed",
            "remove the worktree",
          ),
      });
    } catch (e) {
      failedToast(e, "check the worktree", { params: { thread_id: threadId } });
    }
  }

  const pullItems: MenuItem[] = group
    ? [
        {
          title: "Pull requests",
          icon: "arrow.triangle.pull",
          disabled: !pulls.length && !plan.create.length,
          children: [
            ...pulls.map((pull) => ({
              title: `${pull.name} #${pull.pullRequest.number}`,
              subtitle: pull.pullRequest.title,
              icon: "arrow.up.right" as const,
              onPress: () => void openPullLinkWithToast(pull.pullRequest.url, (target) => Linking.openURL(target), showToast),
            })),
            ...(plan.create.length
              ? [{ title: `${prButtonLabel(plan.create.length)}…`, icon: "arrow.up.doc" as const, onPress: () => createGroupPrs(plan.create.length) }]
              : []),
          ],
        },
      ]
    : git?.is_git
      ? [
          git.pull_request
            ? {
                title: `Pull request #${git.pull_request.number}`,
                subtitle: git.pull_request.title,
                icon: "arrow.triangle.pull",
                onPress: () =>
                  thread?.project_id
                    ? openPullPage({ projectId: thread.project_id, number: git.pull_request!.number, threadId: thread.id })
                    : void openPullLinkWithToast(git.pull_request!.url, (target) => Linking.openURL(target), showToast),
              }
            : { title: "Create pull request…", icon: "arrow.up.doc", disabled: !remote, onPress: createPr },
        ]
      : [];

  const items: MenuItem[] = [
    {
      title: branch ? shortBranch(branch) : computer,
      subtitle: branch ? [projectLabel, computer].filter(Boolean).join(" · ") : projectLabel,
      icon: branch ? "arrow.triangle.branch" : "laptopcomputer",
      onPress: branch
        ? () => {
            void Clipboard.setStringAsync(branch);
            showToast("Branch name copied");
          }
        : () => navigate("Files"),
    },
    { title: "Changes", subtitle: changes, icon: "doc.badge.plus", onPress: () => navigate("Changes") },
    ...((git?.is_git || group)
      ? [{ title: "Commit changes…", icon: "point.topleft.down.to.point.bottomright.curvepath" as const, disabled: !dirty, onPress: commit }]
      : []),
    ...pullItems,
    { title: "Files", icon: "folder.badge.gearshape", onPress: () => navigate("Files") },
    { title: "Terminal", icon: "terminal", onPress: () => navigate("Terminal") },
    {
      title: "Thread",
      icon: "text.bubble",
      children: [
        {
          title: thread?.pinned ? "Unpin" : "Pin",
          icon: "pin",
          onPress: () =>
            void run(
              () => pinThread(thread!, !thread?.pinned),
              thread?.pinned ? "Thread unpinned" : "Thread pinned",
              thread?.pinned ? "unpin the thread" : "pin the thread",
            ),
        },
        ...machineMoves,
        ...(thread && sideChatRefusal(thread) === null
          ? [{
              title: "Side chat",
              subtitle: "Ask beside this thread",
              icon: "bubble.left.and.bubble.right" as const,
              onPress: () =>
                void openSideChat(thread, lists.threads).catch((e) =>
                  failedToast(e, "open a side chat", { params: { thread_id: thread.id } }),
                ),
            }]
          : []),
        { title: "Details", icon: "info.circle", onPress: () => navigate("More") },
        { title: "Agents", subtitle: "Delegated agents and processes", icon: "person.2", onPress: () => openAgents(threadId!, "agents") },
        ...(threadId && (swarmState.swarm || (thread?.provider.kind === "antigravity" && swarmState.supported))
          ? [{
              title: "Swarm",
              subtitle: "Live workers, plan, and messages",
              icon: "person.3" as const,
              onPress: () => (wide ? openInspector("swarm") : openSwarm(threadId)),
            }]
          : []),
        { title: "Preview", subtitle: "Dev servers and pages", icon: "globe", onPress: () => navigate("Preview") },
        { title: "Artifacts", icon: "square.stack.3d.down.right", onPress: () => navigate("Artifacts") },
        { title: "Notes", icon: "doc.text", onPress: () => navigate("Notes") },
        // With a goal set, the goal line under the header is the edit control;
        // the menu entry exists only while there is no line to tap.
        ...(!goal && threadId && !thread?.subagent && goalSupported(threadId)
          ? [{ title: "Set goal…", icon: "target" as const, onPress: () => openThreadGoal(threadId) }]
          : []),
        {
          title: "Connectors and plugins",
          icon: "puzzlepiece.extension",
          onPress: () => router.push({ pathname: "/integrations", params: { threadId } }),
        },
        ...(!group && remote
          ? [
              {
                title: "Open repository",
                subtitle: remote.replace(/^https?:\/\/[^/]+\//, ""),
                icon: "arrow.up.right" as const,
                onPress: () => void Linking.openURL(remote),
              },
            ]
          : []),
      ],
    },
    ...(thread?.worktree && !thread.delegation
      ? [{ title: "Remove worktree…", icon: "minus.circle" as const, destructive: true, onPress: () => void removeWorktree() }]
      : []),
  ];

  return (
    <>
      {/* Keep the trigger visible while the menu expands so the anchor never flickers. */}
      <View
        ref={anchor}
        collapsable={false}
        style={{
          borderRadius: radius.full,
          backgroundColor: colors.surface,
          boxShadow: "0 3px 14px #00000012",
        }}
      >
        <IconButton
          name="ellipsis"
          label="Thread actions"
          disabled={!thread}
          onPress={() => {
            void reload().catch(() => {});
            measureTrigger(anchor.current, (origin) => menu.show({ items, origin }));
          }}
        />
      </View>
      {menu.element}
    </>
  );
}

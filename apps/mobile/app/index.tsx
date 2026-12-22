import { isThreadCached, prefetchThreads, threadHasActivity, warmPressedThread } from "../src/state/runtime";
import { markThreadTap } from "../src/state/devTiming";
import { MinimaHome } from "../src/features/MinimaHome";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Keyboard, ScrollView, View, useWindowDimensions } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Composer } from "../src/features/Composer";
import { MachineTitle } from "../src/features/MachineFilter";
import { MachineChip } from "../src/features/MachineChip";
import { MachineGlyph } from "../src/features/MachineGlyph";
import { SpaceSwitcher } from "../src/features/Spaces";
import { resetDraftChoices, setDraft, useDraft } from "../src/state/draft";
import { plural } from "../src/state/format";
import { isFreeChatProject, type Thread, type UserMessage } from "../src/state/protocol";
import { ensureThread, machineHub, refresh, rpc, startNewChat, supportsOptimisticCreate, useApp, useMachineView } from "../src/state/runtime";
import { homeReach } from "../src/state/homeReach";
import { useLists } from "../src/state/useLists";
import { progressOfLists, useLiveProgressVersion } from "../src/state/liveProgress";
import type { LiveProgressOf } from "../../../packages/koko-client/src/liveProgress";
import { useMachineTarget, recordMachineUse } from "../src/state/machineTarget";
import { useProviders } from "../src/state/machineProviders";
import { queueNewChat } from "../src/state/outbox";
import { newThreadId } from "../src/state/ids";
import { groupCreateFields, supportsWorktree } from "../src/state/groups";
import { currentSpaceId, loadSpacesThroughNetwork, useInSpace, useSpaceProjects, useSpaces } from "../src/state/spaces";
import { activityLine, bucketWord, BUCKET_RANK, byRecentRestoredLive, DEFAULT_FILTER, filterThreads, relativeTime, threadBucket, threadShelves } from "../src/state/threadList";
import { reconcileRestoredPlaces, restoredSortTime } from "../src/state/restoredPlace";
import { attentionSignals, useListState } from "../src/state/listState";
import { StatusGlyph } from "../src/ui/TaskGlyphs";
import { isGroupProject } from "../../../packages/koko-client/src/groups";
import { optimisticThread } from "../../../packages/koko-client/src/newChat";
import { isSubagentThread } from "../../../packages/koko-client/src/subagents";
import { useLayout } from "../src/state/layout";
import { ChromeBar, ChromeProvider, useChromeInsets } from "../src/ui/ChromeBar";
import { ListRow, SectionHeader } from "../src/ui/List";
import { Button, Icon, IconButton, T, Tap, type IconName } from "../src/ui/primitives";
import { CONTENT_MAX_WIDTH, gutter, radius, space, useTheme } from "../src/ui/theme";
import { useSendTransition } from "../src/components/liquid/SendTransition";
import { DRAFT_SEND_THREAD, outgoingBlock } from "../src/state/sendTransition";
import { UserMessageBubble } from "../src/features/UserMessageBubble";

/** Rows in Continue. */
const PICKUP_ROWS = 3;

const SUGGESTIONS: readonly { icon: IconName; title: string; prompt: string }[] = [
  { icon: "hammer", title: "Build something new", prompt: "Help me build " },
  {
    icon: "safari",
    title: "Explore this project",
    prompt: "Explore this project and explain how it is organized.",
  },
  {
    icon: "doc.badge.plus",
    title: "Review recent changes",
    prompt: "Review the recent changes in this project. Look for bugs and improvements.",
  },
];

/** The project's most recent top-level threads (no subagents, delegated children or archived). */
function continueThreads(threads: readonly Thread[], projectId: string | undefined, progressOf?: LiveProgressOf) {
  if (!projectId) return [];
  reconcileRestoredPlaces(threads);
  return threads
    .filter(
      (t) =>
        t.project_id === projectId &&
        !t.parent_thread_id &&
        !isSubagentThread(t) &&
        !t.delegation &&
        t.status !== "archived",
    )
    .sort(byRecentRestoredLive(progressOf))
    .slice(0, PICKUP_ROWS);
}

/** A quiet chip in the footer: an icon, a value and a chevron. */
/** A chip of the row above the composer. It shrinks with the row and truncates its value; `iconOnly` keeps just the icon. */
function FooterChip({
  icon,
  label,
  value,
  onPress,
  chevron = true,
  iconOnly = false,
}: {
  icon: IconName;
  label: string;
  value: string;
  onPress: () => void;
  chevron?: boolean;
  iconOnly?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      feedback="highlight"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 36,
        paddingHorizontal: space.sm,
        borderRadius: radius.full,
        flexShrink: iconOnly ? 0 : 1,
        // An icon-only chip keeps a full touch target; a labelled one may shrink to its icon and an ellipsis.
        minWidth: iconOnly ? 44 : 0,
      }}
    >
      <Icon name={icon} size={15} color={colors.secondary} />
      {!iconOnly && (
        <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
          {value}
        </T>
      )}
      {chevron && !iconOnly && <Icon name="chevron.down" size={9} color={colors.muted} />}
    </Tap>
  );
}

function HomeScreen() {
  const app = useApp();
  const { homeStyle } = useTheme();
  const { compose } = useLocalSearchParams<{ compose?: string }>();
  const [composing, setComposing] = useState(false);
  const reveal = useCallback(() => setComposing(true), []);
  const lists = useLists();
  // Live progress ordering (#658, #745): re-sort when a run anchors or clears.
  const progressVersion = useLiveProgressVersion();
  const progressOf = progressOfLists(lists);
  const draft = useDraft();
  const { colors } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const { regular, sidebarOpen, toggleSidebar } = useLayout();
  const insets = useSafeAreaInsets();
  const chrome = useChromeInsets();
  const sendMotion = useSendTransition();
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const outgoing =
    sendMotion.outgoing?.sourceThreadId === DRAFT_SEND_THREAD
      ? sendMotion.outgoing
      : null;
  useEffect(() => {
    if (focused && outgoing?.receipt && sendMotion.flight?.id !== outgoing.id)
      // On a wide layout the home screen is the detail pane, so swap it in place
      // rather than pushing another entry onto the detail stack.
      (regular ? router.navigate : router.push)({
        pathname: "/thread/[id]",
        params: { id: outgoing.receipt.threadId, created: "1" },
      });
  }, [
    focused,
    regular,
    outgoing?.receipt?.threadId,
    outgoing?.id,
    sendMotion.flight?.id,
  ]);
  const [prompt, setPrompt] = useState("");
  // The computer the phone is at answers (`connected`), or another machine of the network does (`answering`): Home
  // works either way. Inside the reconnect grace Home also stays (`reachable`) with at most one quiet line, and only
  // shows the way to Connections once the drop reads offline or final (#434).
  const view = useMachineView();
  const { connected, answering, reachable, reconnecting } = homeReach(app.status, view.machines);
  const reconnectingName = view.machines.find((machine) => machine.isLocal)?.name;
  useEffect(() => {
    if (!connected && answering) loadSpacesThroughNetwork();
  }, [connected, answering, view.version]);
  // Home works in the active space: a draft project from another space gives way to this one's first.
  const spaceProjects = useSpaceProjects();
  const project =
    spaceProjects.find((p) => p.id === draft.projectId) ??
    spaceProjects.find((p) => !isFreeChatProject(p.id)) ??
    spaceProjects[0];
  const workspaceLabel = draft.worktree ? "Worktree" : "This checkout";
  // Where the thread runs (`state/machineTarget.ts`): the last machine used for the project, else the one the phone is at.
  const target = useMachineTarget(project);
  // Another machine, or the computer the phone is at while it is away: a send there goes through the network (and waits in the outbox when that machine cannot take it now).
  const chosenMachine = target.remote || !target.reachable ? target.chosen : undefined;
  // The agents follow the machine: another machine's come from that machine.
  const providers = useProviders(chosenMachine ? { machineId: chosenMachine.machineId, reachable: target.reachable } : undefined);
  const recent = useMemo(() => continueThreads(lists.threads, project?.id, progressOf), [lists.threads, project?.id, progressVersion]);
  // Home's overview (#436): the same shelves the thread list shows, counted
  // only from what the phone holds in this space. A count with none is
  // omitted, and the whole block hides when nothing runs or waits.
  const listState = useListState();
  const spaces = useSpaces();
  const signals = attentionSignals(listState);
  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const overview = useMemo(() => {
    const spaceThreads = filterThreads({
      threads: lists.threads,
      projects: lists.projects,
      spaceId: currentSpaceId(spaces),
      filter: DEFAULT_FILTER,
      isWorking,
      progressOf,
    });
    const shelves = threadShelves(spaceThreads, signals, isWorking, progressOf);
    // The live line counts only this space's threads and their children.
    const inSpace = new Set(spaceThreads.map((t) => t.id));
    for (const child of Object.values(listState.children))
      if (child.parent_thread_id && inSpace.has(child.parent_thread_id)) inSpace.add(child.id);
    return { ...shelves, spaceThreads, liveLine: activityLine(lists.activity.filter((a) => inSpace.has(a.thread_id))) };
    // `signals` is rebuilt each render from listState; its fields are the deps that matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lists.threads, lists.projects, lists.activity, spaces, listState, isWorking, progressVersion]);
  // Pick-up order: what waits first, then running, then most recent.
  const pickupThreads = useMemo(
    () =>
      recent.filter((t) => t.id !== overview.newestNeedsYou?.id).sort(
        (a, b) =>
          BUCKET_RANK[threadBucket(a, signals, isWorking)] - BUCKET_RANK[threadBucket(b, signals, isWorking)] ||
          byRecentRestoredLive(progressOf)(a, b),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recent, overview.newestNeedsYou, listState, isWorking, progressVersion],
  );
  const liveLine = overview.liveLine;
  const overviewParts = [
    overview.counts.running ? `${overview.counts.running} running` : "",
    overview.counts.needsYou ? plural(overview.counts.needsYou, { one: "{n} needs you", other: "{n} need you" }) : "",
    overview.counts.review ? `${overview.counts.review} to review` : "",
  ].filter(Boolean);
  // The threads Home offers to continue load ahead of a tap (#248).
  useEffect(() => {
    if (focused) prefetchThreads(recent);
  }, [recent, focused]);
  const active = lists.threads.filter((t) =>
    threadHasActivity(t, lists.activity),
  ).length;
  useEffect(() => {
    // Reconciliation, not a choice: the saved defaults may still be loading,
    // and these fills must not block them (`state/draft.ts`).
    if (project && project.id !== draft.projectId)
      setDraft({ projectId: project.id }, { choice: false });
    if (
      providers.length &&
      !providers.some((p) => p.kind === draft.provider && p.available)
    ) {
      const first = providers.find((p) => p.available);
      if (first)
        setDraft({
          provider: first.kind,
          instance: first.instances[0] ?? "default",
          model: "",
          effort: "",
          permission: first.supported_permission_modes.includes(draft.permission)
            ? draft.permission : first.supported_permission_modes[0] ?? "supervised",
        }, { choice: false });
    }
    const selected = providers.find((p) => p.kind === draft.provider && p.available);
    if (selected && !selected.supported_permission_modes.includes(draft.permission)) {
      setDraft({ permission: selected.supported_permission_modes[0] ?? "supervised" }, { choice: false });
    }
  }, [project?.id, providers, draft.projectId, draft.provider, draft.permission]);
  async function send(message: UserMessage) {
    if (!project) throw new Error("Add a project before starting a thread.");
    const provider = { kind: draft.provider, instance: draft.instance };
    // The checkout on the chosen machine; the machine that owns the project instance gets the request.
    const chosen = chosenMachine?.project ?? project;
    const worktree = draft.worktree && supportsWorktree(chosen);
    const params = {
      project_id: chosen.id,
      provider,
      permission_mode: draft.permission,
      use_worktree: worktree,
      ...(draft.model ? { model: draft.model } : {}),
      ...(draft.effort ? { effort: draft.effort } : {}),
      // A group names a base branch per repository instead.
      ...(draft.baseBranch && !isGroupProject(chosen) ? { base_branch: draft.baseBranch } : {}),
      fresh_base: true,
      ...groupCreateFields(chosen, draft, worktree),
      ...(draft.quotedFrom ? { quoted_from: draft.quotedFrom } : {}),
    };
    // The quoted source belongs to this one chat (#290).
    if (draft.quotedFrom) setDraft({ quotedFrom: null });
    if (target.show && target.chosen) recordMachineUse(target.key, target.chosen.machineId);
    if (chosenMachine && !target.reachable) {
      // The machine is away: the thread is ours, and its create waits in the outbox ("Waiting for satyamas"). It is
      // saved there before the chat opens (#534): a failed write throws here, so the composer keeps the draft and its
      // attachments with the error, and no waiting chat is shown.
      const threadId = newThreadId();
      const messageId = newThreadId();
      const holder = machineHub().memberClient();
      let queued: Awaited<ReturnType<typeof queueNewChat>>;
      try {
        queued = await queueNewChat(chosenMachine.machineId, { ...params, message, thread_id: threadId, message_id: messageId });
      } catch (e) {
        // The quote belongs to the draft that stays (#290).
        if (params.quoted_from) setDraft({ quotedFrom: params.quoted_from });
        throw e;
      }
      // The phone moved to another computer during the write: the stored chat restores with that computer's outbox,
      // and nothing opens here.
      if (machineHub().memberClient() !== holder) return undefined;
      let first = true;
      startNewChat(
        {
          threadId,
          messageId,
          message,
          worktree,
          machineId: chosenMachine.machineId,
          machineName: chosenMachine.name,
          thread: optimisticThread({ id: threadId, projectId: project.id, provider, model: draft.model || null, effort: draft.effort || null, permissionMode: draft.permission, message, quotedFrom: draft.quotedFrom ?? undefined }),
        },
        // The first create already ran above; a retry or an edited first message queues again.
        (firstMessage, id) => {
          if (first && id === messageId) {
            first = false;
            return Promise.resolve(queued);
          }
          return queueNewChat(chosenMachine.machineId, { ...params, message: firstMessage, thread_id: threadId, message_id: id });
        },
      );
      // Sent: the next fresh draft takes the saved defaults whole again.
      resetDraftChoices();
      return { threadId, messageId };
    }
    if (chosenMachine || !supportsOptimisticCreate()) {
      // Another machine (or an older daemon) names the thread itself: wait for it, read that machine's list, then open the thread.
      const thread = await rpc("threads.create", { ...params, message });
      await refresh(chosenMachine?.machineId).catch(() => {});
      await ensureThread(thread.id).catch(() => {});
      resetDraftChoices();
      return { threadId: thread.id };
    }
    // Optimistic: the thread id is ours, so the receipt is immediate and the thread opens with the
    // message in flight while the daemon makes it. A failure shows on the thread with Retry.
    const threadId = newThreadId();
    const messageId = newThreadId();
    startNewChat(
      {
        threadId,
        messageId,
        message,
        worktree,
        thread: optimisticThread({
          id: threadId,
          projectId: project.id,
          provider,
          model: draft.model || null,
          effort: draft.effort || null,
          permissionMode: draft.permission,
          message,
          quotedFrom: draft.quotedFrom ?? undefined,
        }),
      },
      (first, id) => rpc("threads.create", { ...params, message: first, thread_id: threadId, message_id: id }),
    );
    resetDraftChoices();
    return { threadId, messageId };
  }
  const minima = homeStyle === "minima" && reachable && !outgoing;
  useEffect(() => {
    if (focused && compose === "1") {
      setComposing(true);
      router.setParams({ compose: undefined });
    }
  }, [focused, compose]);
  useEffect(() => {
    if (outgoing?.receipt || homeStyle === "full") setComposing(false);
  }, [outgoing?.receipt, homeStyle]);
  const pickup = reachable && !outgoing && recent.length > 0;
  const showOverview = reachable && !outgoing && overviewParts.length > 0;
  const open = (thread: Thread) => {
    markThreadTap(thread.id, isThreadCached(thread.id));
    router.push({ pathname: "/thread/[id]", params: { id: thread.id } });
  };
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      {regular ? (
        // The sidebar already carries the brand, threads, and settings, so the
        // split-view home is a clean canvas — just a way back to the rail when
        // it is collapsed.
        <View
          style={{
            paddingTop: insets.top + space.sm,
            paddingHorizontal: space.md,
            paddingBottom: space.xs,
            minHeight: 40,
            flexDirection: "row",
          }}
        >
          {!sidebarOpen && (
            <IconButton
              name="sidebar.left"
              label="Show sidebar"
              onPress={toggleSidebar}
            />
          )}
        </View>
      ) : (
        // The bottom bar carries Threads, Tasks and Notes; the header only
        // names the computer, centred.
        <View
          style={{
            paddingTop: insets.top + space.xs,
            paddingHorizontal: space.sm,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            minHeight: 44,
          }}
        >
          <MachineTitle />
          {minima && (
            <View style={{ position: "absolute", end: space.sm, bottom: 0 }}>
              <IconButton name="gearshape" label="Settings" onPress={() => router.push("/settings")} />
            </View>
          )}
        </View>
      )}
      {minima ? (
        <MinimaHome
          threads={overview.spaceThreads}
          renderThread={(thread) => (
            <ListRow
              title={thread.title || "Untitled thread"}
              subtitle={lists.projectLabelOf(thread)}
              meta={bucketWord(threadBucket(thread, signals, isWorking)) ?? relativeTime(restoredSortTime(thread))}
              dimmed={lists.machineOfThread(thread.id)?.offline}
              onPress={() => open(thread)}
              onPressIn={() => warmPressedThread(thread.id)}
            />
          )}
        />
      ) : (
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{
          flexGrow: 1,
          paddingTop: space.xl,
          paddingBottom: chrome.bottom + space.lg,
          width: "100%",
          maxWidth: CONTENT_MAX_WIDTH,
          alignSelf: "center",
        }}
      >
        {outgoing ? (
          <View style={{ paddingHorizontal: gutter(width) }}>
            <UserMessageBubble
              block={outgoingBlock(outgoing)}
              threadId={outgoing.threadId}
            />
          </View>
        ) : (
          <Animated.View
            entering={FadeIn.duration(280).reduceMotion(ReduceMotion.System)}
            style={{ flexGrow: 1, justifyContent: "center", paddingHorizontal: gutter(width), paddingBottom: space.xl }}
          >
            {/* The space Home works in, always shown so New space and Manage spaces stay one tap away; switching refills Continue and the project chip. */}
            {reachable && (
              <View style={{ alignSelf: "center", marginBottom: space.md }}>
                <SpaceSwitcher compact always />
              </View>
            )}
            <T variant="largeTitle" accessibilityRole="header" style={{ textAlign: "center" }}>
              What are we building?
            </T>
            {!reachable && (
              <T variant="subhead" tone="secondary" style={{ marginTop: space.sm, maxWidth: 320, alignSelf: "center", textAlign: "center" }}>
                Work with your coding agents from anywhere.
              </T>
            )}
            {reconnecting && (
              <T variant="subhead" tone="secondary" accessibilityLiveRegion="polite" style={{ marginTop: space.sm, maxWidth: 320, alignSelf: "center", textAlign: "center" }}>
                {reconnectingName ? `Reconnecting to ${reconnectingName}…` : "Reconnecting…"}
              </T>
            )}
            {!reachable && (
              <View style={{ marginTop: space.xl, alignSelf: "center" }}>
                <Button
                  onPress={() =>
                    app.activeId
                      ? router.push("/settings")
                      : router.push("/connect")
                  }
                  icon={app.activeId ? "wifi" : "laptopcomputer.and.iphone"}
                >
                  {app.activeId ? "Open connections" : "Connect your computer"}
                </Button>
              </View>
            )}
          </Animated.View>
        )}
        {showOverview && (
          <View>
            <SectionHeader title="Overview" inset first={!pickup} />
            <Tap
              label={regular ? overviewParts.join(", ") : `${overviewParts.join(", ")}. See all threads`}
              feedback="highlight"
              onPress={regular ? undefined : () => router.push("/library")}
              style={{ paddingHorizontal: gutter(width), minHeight: 44, justifyContent: "center" }}
            >
              <T variant="subhead" style={{ fontVariant: ["tabular-nums"] }}>
                {overviewParts.join(" · ")}
              </T>
              {liveLine ? (
                <T variant="footnote" tone="secondary">
                  {liveLine}
                </T>
              ) : null}
            </Tap>
            {overview.newestNeedsYou ? (
              <ListRow
                title={overview.newestNeedsYou.title || "Untitled thread"}
                meta={bucketWord(threadBucket(overview.newestNeedsYou, signals, isWorking)) ?? "Needs you"}
                label={`${overview.newestNeedsYou.title || "Untitled thread"}, ${bucketWord(threadBucket(overview.newestNeedsYou, signals, isWorking)) ?? "needs you"}`}
                leading={<StatusGlyph phase="waiting" animated />}
                separator={false}
                onPress={() => open(overview.newestNeedsYou!)}
                onPressIn={() => warmPressedThread(overview.newestNeedsYou!.id)}
              />
            ) : null}
          </View>
        )}
        {pickup && (
          <View>
            {recent.length > 0 && (
              <>
                <SectionHeader
                  title="Continue"
                  action={{ title: "See all", label: "See all threads", onPress: () => router.push("/library") }}
                  inset
                  first
                />
                {pickupThreads.map((thread, index) => {
                  const working = threadHasActivity(thread, lists.activity);
                  const home = lists.machineOfThread(thread.id);
                  return (
                    <ListRow
                      key={thread.id}
                      dimmed={home?.offline}
                      trailing={home?.showGlyph ? <MachineGlyph glyph={home.glyph} /> : undefined}
                      title={thread.title || "Untitled thread"}
                      meta={
                        home?.offline
                          ? relativeTime(restoredSortTime(thread))
                          : bucketWord(threadBucket(thread, signals, isWorking)) ??
                            (working ? "Working" : relativeTime(restoredSortTime(thread)))
                      }
                      label={`${thread.title || "Untitled thread"}, ${home?.offline ? "Offline" : bucketWord(threadBucket(thread, signals, isWorking)) ?? (working ? "Working" : relativeTime(restoredSortTime(thread)))}`}
                      separator={index < pickupThreads.length - 1}
                      onPress={() => open(thread)}
                      onPressIn={() => warmPressedThread(thread.id)}
                    />
                  );
                })}
              </>
            )}
          </View>
        )}
        {reachable && !outgoing && !pickup && !showOverview && (
          <View>
            {SUGGESTIONS.map((item) => (
              <ListRow
                key={item.title}
                title={item.title}
                leading={item.icon}
                onPress={() => setPrompt(item.prompt)}
              />
            ))}
          </View>
        )}
      </ScrollView>
      )}
      {minima && !composing && (
        <View style={{ paddingHorizontal: gutter(width), paddingVertical: space.sm, maxWidth: CONTENT_MAX_WIDTH, width: "100%", alignSelf: "center" }}>
          <Button role="prominent" icon="square.and.pencil" onPress={reveal}>New thread</Button>
        </View>
      )}
      <KeyboardStickyView
        offset={{ closed: 0, opened: insets.bottom }}
        style={minima
          ? { position: "absolute", start: 0, end: 0, bottom: 0, display: composing ? "flex" : "none" }
          : { position: "absolute", start: 0, end: 0, bottom: 0 }}
      >
        <ChromeBar edge="bottom" style={{ position: "relative" }}>
          <View
            style={{
              width: "100%",
              maxWidth: CONTENT_MAX_WIDTH,
              alignSelf: "center",
              paddingTop: space.xs,
              paddingBottom: space.sm,
              gap: space.xs,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: space.sm,
                paddingHorizontal: space.sm,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1, minWidth: 0 }}>
                <FooterChip
                  icon="folder"
                  label={project ? `Change project, ${project.name}` : "Add a project"}
                  value={project?.name ?? (reachable ? "Choose a project" : "No computer connected")}
                  chevron={!!project}
                  onPress={() => router.push(reachable ? "/project-picker" : "/connect")}
                />
                {reachable ? <MachineChip target={target} /> : null}
                {reachable && supportsWorktree(project) && (
                  <FooterChip
                    icon="arrow.triangle.branch"
                    label={`Thread setup, ${workspaceLabel}`}
                    value={workspaceLabel}
                    // Beside the machine chip on a phone (or with large text) the row has no room for three labels:
                    // the setup chip keeps its icon, and the project and machine names truncate.
                    iconOnly={target.show && width / fontScale < 430}
                    onPress={() => router.push("/configure")}
                  />
                )}
              </View>
              {minima && (
                <IconButton name="chevron.down" label="Collapse composer" onPress={() => {
                  Keyboard.dismiss();
                  setComposing(false);
                }} />
              )}
              {(active > 0 || app.approvals.length > 0) && (
                <Tap
                  label="View agent activity"
                  feedback="highlight"
                  onPress={() => router.push("/activity")}
                  style={{ flexDirection: "row", alignItems: "center", minHeight: 36, paddingHorizontal: space.sm, borderRadius: radius.full, flexShrink: 0 }}
                >
                  <T variant="footnote" tone="accent" style={{ fontWeight: "600" }}>
                    {app.approvals.length
                      ? plural(app.approvals.length, { one: "{n} needs you", other: "{n} need you" })
                      : `${active} working`}
                  </T>
                </Tap>
              )}
            </View>
            <Composer
              focusOnOpen={minima && composing}
              onReveal={minima ? reveal : undefined}
              onSend={send}
              disabled={!answering || !project}
              prompt={prompt}
              onPromptConsumed={() => setPrompt("")}
            />
          </View>
        </ChromeBar>
      </KeyboardStickyView>
    </View>
  );
}

export default function Home() {
  return (
    <ChromeProvider>
      <HomeScreen />
    </ChromeProvider>
  );
}

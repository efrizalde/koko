import { nextHeading } from "../src/state/headingHistory";
import { newThreadHeadings } from "../src/state/newThreadHeadings";
import { router, useFocusEffect, useLocalSearchParams, usePathname } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Keyboard, ScrollView, View, useWindowDimensions } from "react-native";
import { KeyboardStickyView, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { FadeIn, FadeInUp, FadeOutDown, ReduceMotion, useAnimatedStyle, useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ProjectContextRow } from "../src/features/ProjectContextRow";
import { Composer } from "../src/features/Composer";
import { MachineTitle } from "../src/features/MachineFilter";
import { MachineChip } from "../src/features/MachineChip";
import { resetDraftChoices, setDraft, useDraft } from "../src/state/draft";
import { FREE_CHAT_PROJECT_ID, isFreeChatProject, type UserMessage } from "../src/state/protocol";
import { ensureThread, machineHub, refresh, rpc, startNewChat, supportsOptimisticCreate, useApp, useMachineView } from "../src/state/runtime";
import { homeReach } from "../src/state/homeReach";
import { useMachineTarget, recordMachineUse } from "../src/state/machineTarget";
import { useProviders } from "../src/state/machineProviders";
import { queueNewChat } from "../src/state/outbox";
import { newThreadId } from "../src/state/ids";
import { groupCreateFields, supportsWorktree } from "../src/state/groups";
import { loadSpacesThroughNetwork, useSpaceProjects } from "../src/state/spaces";
import { isGroupProject } from "../../../packages/koko-client/src/groups";
import { optimisticThread } from "../../../packages/koko-client/src/newChat";
import { useLayout } from "../src/state/layout";
import { ChromeBar, ChromeProvider, useChromeInsets } from "../src/ui/ChromeBar";
import { DURATION, EASE_OUT } from "../src/components/liquid/motion";
import { KokoPal } from "../src/ui/KokoPal";
import { Button, Icon, IconButton, T, Tap, type IconName } from "../src/ui/primitives";
import { CONTENT_MAX_WIDTH, gutter, radius, space, useTheme } from "../src/ui/theme";
import { useSendTransition } from "../src/components/liquid/SendTransition";
import { DRAFT_SEND_THREAD, outgoingBlock } from "../src/state/sendTransition";
import { UserMessageBubble } from "../src/features/UserMessageBubble";
import { savedProvider, selectableProviders } from "../../../packages/koko-client/src/unifiedProviders";

const STARTERS: readonly { icon: IconName; title: string; prompt: string; projectPrompt?: string }[] = [
  { icon: "hammer", title: "Build", prompt: "Help me build " },
  {
    icon: "safari", title: "Explore", prompt: "Help me explore ",
    projectPrompt: "Explore this project and explain how it is organized.",
  },
  {
    icon: "doc.badge.plus", title: "Review", prompt: "Review this and suggest improvements: ",
    projectPrompt: "Review the recent changes in this project. Look for bugs and improvements.",
  },
];

function RollingHeading({ focused, reachable }: { focused: boolean; reachable: boolean }) {
  const [index, setIndex] = useState<number | null>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (focused) setIndex(nextHeading());
  }, [focused]);
  useEffect(() => {
    if (!focused || !reachable || reduced) return;
    const timer = setInterval(() => setIndex(nextHeading()), 10_000);
    return () => clearInterval(timer);
  }, [focused, reachable, reduced]);
  return (
    <View style={{ minHeight: 68, justifyContent: "center", overflow: "hidden" }}>
      {index !== null && <Animated.View key={index} entering={!reduced ? FadeInUp.duration(300) : undefined}
        exiting={reduced ? undefined : FadeOutDown.duration(190)}>
        <T variant="title" accessibilityRole="header" style={{ textAlign: "center" }}>{newThreadHeadings[index]}</T>
      </Animated.View>}
    </View>
  );
}

function NewThreadScreen() {
  const root = usePathname() === "/";
  const { fromFeed } = useLocalSearchParams<{ fromFeed?: string }>();
  const reduced = useReducedMotion();
  const hero = !root && fromFeed === "1";
  const app = useApp();
  const draft = useDraft();
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const { regular, sidebarOpen, toggleSidebar } = useLayout();
  const insets = useSafeAreaInsets();
  const chrome = useChromeInsets();
  const { height, progress } = useReanimatedKeyboardAnimation();
  // Mirror StickyView's displacement on the UI thread, including interactive dismissal.
  const viewport = useAnimatedStyle(() => ({
    marginBottom: chrome.bottom + Math.max(0, -height.value - progress.value * insets.bottom),
  }));
  const sendMotion = useSendTransition();
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const outgoing =
    sendMotion.outgoing?.sourceThreadId === DRAFT_SEND_THREAD && !sendMotion.outgoing.opened
      ? sendMotion.outgoing
      : null;
  useEffect(() => {
    if (!focused || !outgoing?.receipt || sendMotion.flight?.id === outgoing.id) return;
    // The transcript may arrive after Back. Keep the pending bubble on the
    // destination, but never replay this navigation when the draft regains focus.
    sendMotion.opened(outgoing.id);
    const open = regular ? router.navigate : hero ? router.replace : router.push;
    open({
      pathname: "/thread/[id]",
      params: { id: outgoing.receipt.threadId, created: "1" },
    });
  }, [
    focused,
    regular,
    hero,
    sendMotion.opened,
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
  // A first Free chat has no project row yet. The daemon creates it lazily.
  const spaceProjects = useSpaceProjects();
  const project = spaceProjects.find(p => p.id === draft.projectId && !isFreeChatProject(p.id));
  const projectId = project?.id ?? FREE_CHAT_PROJECT_ID;
  const workspaceLabel = supportsWorktree(project)
    ? [draft.worktree ? "Worktree" : "This checkout", draft.baseBranch].filter(Boolean).join(" · ")
    : undefined;
  // Where the thread runs (`state/machineTarget.ts`): the last machine used for the project, else the one the phone is at.
  const target = useMachineTarget(project);
  // Another machine, or the computer the phone is at while it is away: a send there goes through the network (and waits in the outbox when that machine cannot take it now).
  const chosenMachine = target.remote || !target.reachable ? target.chosen : undefined;
  // The agents follow the machine: another machine's come from that machine.
  const providers = selectableProviders(useProviders(chosenMachine ? { machineId: chosenMachine.machineId, reachable: target.reachable } : undefined));
  useEffect(() => {
    // Reconciliation, not a choice: the saved defaults may still be loading,
    // and these fills must not block them (`state/draft.ts`).
    if (!draft.projectId) setDraft({ projectId }, { choice: false });
    if (
      providers.length &&
      !providers.some((p) => p.kind === draft.provider && p.available)
    ) {
      const available = providers.filter((p) => p.available);
      const first = savedProvider(available, draft.provider) ?? available[0];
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
  }, [projectId, providers, draft.projectId, draft.provider, draft.permission]);
  async function send(message: UserMessage) {
    const provider = { kind: draft.provider, instance: draft.instance };
    // The checkout on the chosen machine; the machine that owns the project instance gets the request.
    const chosen = chosenMachine?.project ?? project;
    const worktree = draft.worktree && supportsWorktree(chosen);
    const params = {
      ...(chosen ? { project_id: chosen.id } : {}),
      provider,
      permission_mode: draft.permission,
      use_worktree: worktree,
      ...(draft.model ? { model: draft.model } : {}),
      ...(draft.effort ? { effort: draft.effort } : {}),
      // A group names a base branch per repository instead.
      ...(chosen && draft.baseBranch && !isGroupProject(chosen) ? { base_branch: draft.baseBranch } : {}),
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
          thread: optimisticThread({ id: threadId, projectId, provider, model: draft.model || null, effort: draft.effort || null, permissionMode: draft.permission, message, quotedFrom: draft.quotedFrom ?? undefined }),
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
    if (!supportsOptimisticCreate(chosenMachine?.machineId)) {
      // An older daemon names the thread itself: wait for it, read that machine's list, then open the thread.
      const thread = await rpc("threads.create", { ...params, message }, chosenMachine?.machineId);
      await refresh(chosenMachine?.machineId).catch(() => {});
      await ensureThread(thread.id).catch(() => {});
      resetDraftChoices();
      return { threadId: thread.id };
    }
    // Optimistic, on this computer or another reachable one: the thread id is ours, so the receipt
    // is immediate and the thread opens with the message in flight while the daemon makes it. A
    // failure keeps the chat open with its prompt and Retry (#558), instead of dropping back to
    // this draft with only an error.
    const threadId = newThreadId();
    const messageId = newThreadId();
    startNewChat(
      {
        threadId,
        messageId,
        message,
        worktree,
        ...(chosenMachine ? { machineId: chosenMachine.machineId, machineName: chosenMachine.name } : {}),
        thread: optimisticThread({
          id: threadId,
          projectId,
          provider,
          model: draft.model || null,
          effort: draft.effort || null,
          permissionMode: draft.permission,
          message,
          quotedFrom: draft.quotedFrom ?? undefined,
        }),
      },
      async (first, id) => {
        const thread = await rpc("threads.create", { ...params, message: first, thread_id: threadId, message_id: id }, chosenMachine?.machineId);
        // Read that machine's list before the chat loads, so its thread routes to its owner.
        if (chosenMachine) await refresh(chosenMachine.machineId).catch(() => {});
        return thread;
      },
    );
    resetDraftChoices();
    return { threadId, messageId };
  }
  return (
    <View style={{ flex: 1, backgroundColor: colors.page }}>
      {regular && root ? (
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
        <View style={{ paddingTop: insets.top + space.xs, paddingHorizontal: space.sm, flexDirection: "row", alignItems: "center" }}>
          {!root && <IconButton name="chevron.left" label="Back" onPress={() => router.canGoBack() ? router.back() : router.replace("/")} />}
          <T variant="headline" style={{ flex: 1 }} numberOfLines={1}>{root ? "Welcome" : "New thread"}</T>
          <MachineTitle />
        </View>
      )}
      <Animated.ScrollView
        style={[{ flex: 1 }, viewport]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: outgoing ? "flex-start" : "center",
          paddingVertical: space.sm,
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
            entering={FadeIn.duration(140).reduceMotion(ReduceMotion.System)}
            style={{ alignItems: "center", paddingHorizontal: gutter(width) }}
          >
            {!regular && <KokoPal mood="welcome" size={80} />}
            <RollingHeading focused={focused} reachable={reachable} />
            {reachable && (
              <ProjectContextRow
                project={project?.name ?? "Free chat"}
                workspace={workspaceLabel}
                onProject={() => {
                  Keyboard.dismiss();
                  router.push("/project-picker");
                }}
                onWorkspace={() => {
                  Keyboard.dismiss();
                  router.push("/configure");
                }}
              />
            )}
            {!reachable && (
              <T variant="subhead" tone="secondary" style={{ marginTop: space.sm, maxWidth: 320, alignSelf: "center", textAlign: "center" }}>
                Work with your coding agents from anywhere.
              </T>
            )}
            {reconnecting && (
              <Tap label="Open machines" onPress={() => router.push("/machines")} style={{ minHeight: 44, justifyContent: "center" }}>
                <T variant="subhead" tone="secondary" accessibilityLiveRegion="polite" style={{ maxWidth: 320, alignSelf: "center", textAlign: "center" }}>
                  {reconnectingName ? `Reconnecting to ${reconnectingName}…` : "Reconnecting…"}
                </T>
              </Tap>
            )}
            {!reachable && (
              <View style={{ marginTop: space.xl, alignSelf: "center" }}>
                <Button
                  onPress={() =>
                    app.activeId
                      ? router.push("/machines")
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
      </Animated.ScrollView>
      {/* StickyView interpolates the safe area itself. Changing its endpoint on keyboard events causes a jump. */}
      <KeyboardStickyView
        offset={{ closed: 0, opened: insets.bottom }}
        style={{ position: "absolute", start: 0, end: 0, bottom: 0 }}
      >
        <ChromeBar edge="bottom" style={{ position: "relative", backgroundColor: colors.background }}>
          <Animated.View
            entering={hero && !reduced ? composerEntry : undefined}
            style={{
              width: "100%",
              maxWidth: CONTENT_MAX_WIDTH,
              alignSelf: "center",
              paddingTop: space.xs,
              paddingBottom: space.sm,
              gap: space.xs,
            }}
          >
            {reachable && !outgoing && (
              <ScrollView
                horizontal
                keyboardShouldPersistTaps="always"
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ flexGrow: 1, paddingHorizontal: gutter(width), gap: space.sm }}
                style={{ flexGrow: 0 }}
              >
                {STARTERS.map(item => (
                  <Tap key={item.title} label={item.title} onPress={() => setPrompt(project && item.projectPrompt ? item.projectPrompt : item.prompt)}
                    style={{ minWidth: (Math.min(CONTENT_MAX_WIDTH, width) - 2 * (gutter(width) + space.sm)) / STARTERS.length,
                      flexDirection: "row", gap: 6, alignItems: "center", justifyContent: "center",
                      paddingHorizontal: 12, borderRadius: radius.full, backgroundColor: colors.raised }}>
                    <Icon name={item.icon} size={15} color={colors.secondary} />
                    <T variant="footnote">{item.title}</T>
                  </Tap>
                ))}
              </ScrollView>
            )}
            {reachable && (target.show || outgoing) && (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: gutter(width) }}>
                <MachineChip target={target} />
                {outgoing && <ProjectContextRow project={project?.name ?? "Free chat"} workspace={workspaceLabel} />}
              </View>
            )}
            <Composer
              autoFocus={hero}
              onSend={send}
              disabled={!answering}
              prompt={prompt}
              onPromptConsumed={() => setPrompt("")}
            />
          </Animated.View>
        </ChromeBar>
      </KeyboardStickyView>
    </View>
  );
}

// Only the keyboard moves the composer.
const composerEntry = FadeIn.duration(DURATION.state).easing(EASE_OUT);

export default function NewThread() {
  return (
    <ChromeProvider>
      <NewThreadScreen />
    </ChromeProvider>
  );
}

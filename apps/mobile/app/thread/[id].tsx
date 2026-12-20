import { createHistoryPagingGate, HISTORY_PREFETCH_SCREENS, openAnchor } from "../../../../packages/koko-client/src/historyPaging";
import { useOpenAtLastMessage } from "../../src/state/openAtLast";
import { isCoordinatorThread } from "../../../../packages/koko-client/src/coordinator";
import { canSteer, isSteerTurnEnded, runningTurnId } from "../../../../packages/koko-client/src/steering";
import { requestStopPending, stopPendingActive, STOP_PENDING_TIMEOUT_MS, type StopPending } from "../../../../packages/koko-client/src/stopPending";
import { isChildThread, isSubagentThread, subagentThreadPhase } from "../../../../packages/koko-client/src/subagents";
import { ChatFileContext } from "../../src/state/chatFileContext";
import { createFirstMessageEdit, draftCarry } from "../../src/state/failedChatDraftModel";
import { randomUUID } from "expo-crypto";
import {
  LegendList,
  type LegendListRef,
} from "@legendapp/list/react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Keyboard, Platform, View, useWindowDimensions } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated, { FadeIn, FadeOut, useSharedValue } from "react-native-reanimated";
import { ApprovalPanel, AsyncQuestions, isQuestionApproval } from "../../src/features/Approvals";
import { HoistedQuestionsContext, QuestionSheet } from "../../src/features/QuestionSheet";
import { Composer } from "../../src/features/Composer";
import { ArchivedBar } from "../../src/features/ArchivedBar";
import { InspectorColumn } from "../../src/features/Inspector";
import { TranscriptRow } from "../../src/features/Transcript";
import { ThreadPanels } from "../../src/features/ThreadPanels";
import { QuotedFromDivider, SubagentDivider, SubagentEndRow } from "../../src/features/SubagentDividers";
import { onEditPending, sendWithPending, settlePending, usePendingSends, withPending } from "../../src/state/pendingSends";
import { WorkspaceMenu } from "../../src/features/WorkspaceMenu";
import { AgentsCapsule, openAgents, useAgents } from "../../src/features/AgentsSheet";
import { agentsCapsuleLabel } from "../../src/state/agents";
import { HeldBubbles, useHeldMessages, useSenderName } from "../../src/features/HeldMessages";
import { ChildThreadBar } from "../../src/features/ChildThreadBar";
import { MachineGlyph } from "../../src/features/MachineGlyph";
import { InboundBanner } from "../../src/features/InboundBanner";
import { MoveBanner } from "../../src/features/MoveBanner";
import { ExpiredAnswersBanner } from "../../src/features/ExpiredAnswers";
import { machineParity } from "../../src/state/machineActions";
import { threadMachineLine } from "../../src/state/threadMachineModel";
import { QueuedCapsule } from "../../src/features/QueuedPrompts";
import { useLayout } from "../../src/state/layout";
import {
  connect,
  problemFor,
  loadThread,
  ensureThread,
  loadEarlier,
  machineHub,
  newChats,
  refresh,
  rpc,
  threadMachine,
  useApp,
  useMachineView,
  useNewChat,
  useThread,
  useThreadConnection,
} from "../../src/state/runtime";
import type { ProblemModel } from "../../src/state/problems";
import { ProblemState } from "../../src/ui/Problem";
import { useLists } from "../../src/state/useLists";
import { markThreadContent } from "../../src/state/devTiming";
import { useSyncIndicator } from "../../src/state/useSyncIndicator";
import { NEW_CHAT_FAILED, type NewChat } from "../../../../packages/koko-client/src/newChat";
import { partToken } from "../../../../packages/koko-client/src/composerTokens";
import { newThreadId } from "../../src/state/ids";
import {
  createTurnRows,
  type TurnRow,
} from "../../src/state/turnRows";
import { useTranscriptDensity } from "../../src/state/transcriptDensity";
import { clearPinJump, pendingPinJump, pinNeedsExpand, pinRowIndex, subscribePinJump } from "../../src/state/pins";
import { FindInThread } from "../../src/features/FindInThread";
import { FindHighlightProvider } from "../../src/ui/FindHighlight";
import { findExpandTurnIds, findHitKey, findRowIndex } from "../../src/state/findModel";
import type { ThreadFindHit } from "../../src/state/protocol";
import { flushReadingPositions, readReadingPosition, rememberReadingPosition } from "../../src/state/readingPosition";
import { planRestore, restoreOffset, scrollSample } from "../../src/state/readingPositionModel";
import type { ContentPart, Thread, UserMessage } from "../../src/state/protocol";
import { isInlinePart } from "../../src/state/inlineMessage";
import { DURATION } from "../../src/components/liquid/motion";
import { ChromeBar, ChromeProvider, useChromeInsets } from "../../src/ui/ChromeBar";
import { usePageSettled } from "../../src/ui/usePageSettled";
import {
  Empty,
  ErrorBanner,
  Icon,
  IconButton,
  T,
  Tap,
} from "../../src/ui/primitives";
import { CONTENT_MAX_WIDTH, gutter, radius, space, useTheme } from "../../src/ui/theme";
import { PREPARING_WORKTREE } from "../../../../packages/koko-client/src/newChat";
import { waitingLabel } from "../../../../packages/koko-client/src/pendingSends";
import { Working } from "../../src/ui/Working";
import { useSendTransition } from "../../src/components/liquid/SendTransition";
import { createOutgoingProjection } from "../../src/state/sendTransition";
import {
  advanceSendHold,
  createSendHold,
  maintainAtEnd,
  shouldInstantRepin,
  workingSlotShown,
  SEND_HOLD_CAP_MS,
  type SendHold,
  type SendHoldEvent,
} from "../../src/state/sendHoldModel";

const followOptions = { animated: false };
const anchorOptions = { data: true, size: true };
const viewabilityConfig = { id: "transcript", itemVisiblePercentThreshold: 1 };
const rowKey = (row: TurnRow) => row.key;
const rowType = (row: TurnRow) =>
  row.kind === "block" ? row.block.kind : row.kind;
const messageText = (message: UserMessage) =>
  message.parts.filter((part) => part.type === "text" || isInlinePart(part)).map((part) => (part.type === "text" ? part.text : partToken(part) ?? "")).join("");
/** A message's images and files, which go back to the composer's tray rather than its text. */
const messageAttachments = (message: UserMessage) => message.parts.filter((part) => part.type !== "text" && !isInlinePart(part));

/** A new chat whose create failed: the message stays above, with Try again (same thread id) and Edit. */
function NewChatFailed({ chat, onEdit }: { chat: NewChat; onEdit: () => void }) {
  // Dismissed for this failure only: a new failure (another message id or error) shows again.
  // The prompt above stays readable and copyable either way, and sending from the composer
  // still retries the chat first, with the first prompt unchanged.
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const failure = `${chat.messageId}:${chat.error ?? ""}`;
  if (dismissedFor === failure) return null;
  return (
    <View>
      <T variant="footnote" tone="negative" style={{ paddingHorizontal: 16, fontWeight: "600" }}>
        This chat could not start
      </T>
      <ErrorBanner
        error={chat.error || NEW_CHAT_FAILED}
        onRetry={() => void newChats.retry(chat.threadId)}
      />
      <View style={{ flexDirection: "row" }}>
        <Tap label="Edit message" onPress={onEdit} style={{ alignSelf: "flex-start", paddingVertical: 8, paddingHorizontal: 16 }}>
          <T variant="label" tone="secondary">Edit message</T>
        </Tap>
        <Tap label="Dismiss" onPress={() => setDismissedFor(failure)} style={{ alignSelf: "flex-start", paddingVertical: 8, paddingHorizontal: 16 }}>
          <T variant="label" tone="secondary">Dismiss</T>
        </Tap>
      </View>
    </View>
  );
}

/** The topmost known ancestor. A broken chain ends at the last parent id the daemon reported. */
function mainConversation(thread: Thread, threads: readonly Thread[]): { id: string; title?: string } | null {
  const byId = new Map(threads.map((item) => [item.id, item]));
  const seen = new Set<string>([thread.id]);
  let id = thread.parent_thread_id ?? null;
  let found: { id: string; title?: string } | null = null;
  while (id && !seen.has(id)) {
    seen.add(id);
    const parent = byId.get(id);
    found = { id, title: parent?.title };
    id = parent?.parent_thread_id ?? null;
  }
  return found;
}

/**
 * Title + subtitle (or, for a thread another thread started, a breadcrumb back to the
 * main conversation), with a chevron that says the title opens the thread's details.
 */
function ThreadHeader({ thread, threadId, onFind }: { thread?: Thread | null; threadId: string; onFind: () => void }) {
  // Every machine's projects and threads: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const { regular, wide, sidebarOpen, toggleSidebar, inspectorOpen, inspectorTab, toggleInspector } = useLayout();
  const main = thread?.parent_thread_id ? mainConversation(thread, lists.threads) : null;
  const subtitle = [thread ? lists.projectLabelOf(thread) : "Workspace", thread?.worktree?.branch].filter(Boolean).join(" · ");
  // With two or more machines the subtitle also says where the thread runs, the machine the phone is at included (ADE-99 §2.2).
  const view = useMachineView();
  const hostId = thread ? machineHub().machineOfThread(thread.id) : undefined;
  const host = hostId && machineParity(hostId) ? view.machines.find((m) => m.machineId === hostId) : undefined;
  const hostLine = threadMachineLine(view.machines.length, host);
  const openDetails = () => router.push({ pathname: "/workspace", params: { threadId, tab: "More" } });
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.sm, paddingVertical: 6 }}>
      {regular ? (
        !sidebarOpen ? <IconButton name="sidebar.left" label="Show sidebar" onPress={toggleSidebar} /> : null
      ) : (
        <IconButton
          name="chevron.left"
          label="Back"
          onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
        />
      )}
      <View style={{ flex: 1, paddingHorizontal: space.xs }}>
        <Tap
          label={`${thread?.title || "New thread"}. Open thread details`}
          feedback="none"
          onPress={openDetails}
          style={{ minHeight: main ? 24 : 44, alignItems: "flex-start" }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, maxWidth: "100%" }}>
            <T variant="headline" numberOfLines={1} style={{ flexShrink: 1 }}>
              {thread?.title || "New thread"}
            </T>
            <Icon name="chevron.down" size={10} color={colors.muted} />
          </View>
          {!main && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%" }}>
              <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                {subtitle}
              </T>
              {hostLine && host ? (
                <View accessible accessibilityLabel={`Runs ${hostLine}`} style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 2 }}>
                  <MachineGlyph glyph={host.glyph} size={14} />
                  <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                    {hostLine}
                  </T>
                </View>
              ) : null}
            </View>
          )}
        </Tap>
        {main && (
          <Tap
            label={`Back to main conversation${main.title ? `, ${main.title}` : ""}`}
            feedback="none"
            hitSlop={{ top: 4, bottom: 8 }}
            onPress={() => router.dismissTo({ pathname: "/thread/[id]", params: { id: main.id } })}
            style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 20, alignSelf: "flex-start" }}
          >
            <Icon name="arrow.turn.up.left" size={12} color={colors.accent} />
            <T variant="footnote" tone="accent" numberOfLines={1} style={{ flexShrink: 1 }}>
              {main.title || "Main conversation"}
            </T>
          </Tap>
        )}
      </View>
      {isCoordinatorThread(thread) && thread && (
        <IconButton
          name="book.pages"
          label="Project brief, setup and memory"
          onPress={() =>
            router.push({ pathname: "/project-space", params: { projectId: thread.coordinator_project_id! } })
          }
        />
      )}
      {wide && (
        <IconButton
          name="sidebar.right"
          label={inspectorOpen ? "Hide inspector" : "Show inspector"}
          color={inspectorOpen ? colors.accent : undefined}
          onPress={() => toggleInspector(inspectorTab)}
        />
      )}
      <IconButton name="magnifyingglass" label="Find in thread" onPress={onFind} />
      <WorkspaceMenu thread={thread} />
    </View>
  );
}

/** The only floating control: back to the end of the conversation. */
function JumpToLatest({ bottom, onPress }: { bottom: number; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Animated.View
      entering={FadeIn.duration(DURATION.enter)}
      exiting={FadeOut.duration(DURATION.exit)}
      pointerEvents="box-none"
      style={{ position: "absolute", start: 0, end: 0, bottom: bottom + space.md, alignItems: "center" }}
    >
      <Tap
        label="Jump to latest message"
        onPress={onPress}
        hitSlop={4}
        style={{
          width: 36,
          height: 36,
          minHeight: 36,
          minWidth: 36,
          alignItems: "center",
          borderRadius: radius.full,
          backgroundColor: colors.raised,
          borderWidth: 0.5,
          borderColor: colors.line,
          boxShadow: "0 2px 10px #00000026",
        }}
      >
        <Icon name="arrow.down.to.line" size={16} />
      </Tap>
    </Animated.View>
  );
}

export default function ThreadScreen() {
  return (
    <ChromeProvider>
      <ThreadScreenBody />
    </ChromeProvider>
  );
}

function ThreadScreenBody() {
  const { id, created } = useLocalSearchParams<{ id: string; created?: string }>();
  // Android push: the first frame draws chrome plus the first screenful
  // from the phone's copies. Rows past that and older transcript pages
  // wait until the slide lands. A just-created thread arrives instantly
  // (the send flight is its transition), so it starts settled.
  const pageSettled = usePageSettled(created === "1" ? "instant" : "push");
  const app = useApp();
  const snapshot = useThread(id);
  // Pending questions hoist into one sheet above the composer (#599); other
  // approvals stay inline in the transcript.
  const [questionCollapseSignal, setQuestionCollapseSignal] = useState(0);
  const questionApprovals = snapshot.pendingApprovals.filter(isQuestionApproval);
  const questionIds = [
    ...questionApprovals.map((a) => a.id),
    ...(snapshot.pendingQuestions ?? []).map((q) => q.id),
  ];
  const hoistedQuestionIds = useMemo(() => new Set(questionApprovals.map((a) => a.id)), [snapshot.pendingApprovals]);
  const sendMotion = useSendTransition();
  const outgoing =
    sendMotion.outgoing?.threadId === id ? sendMotion.outgoing : null;
  const { colors } = useTheme();
  const { wide, openInspector } = useLayout();
  const { width } = useWindowDimensions();
  const chrome = useChromeInsets();
  const scrollY = useSharedValue(0);
  const [error, setError] = useState<ProblemModel | "">("");
  // A saved reading place (#397) starts the list away from the end, so
  // follow-to-bottom cannot yank it before the restore decision below.
  const openAtLast = useOpenAtLastMessage();
  const [away, setAway] = useState(
    () => !!readReadingPosition(machineHub().machineOfThread(id) ?? "", id),
  );
  const [focused, setFocused] = useState(true);
  const [following, setFollowing] = useState(
    () => !readReadingPosition(machineHub().machineOfThread(id) ?? "", id),
  );
  // Hidden until the open-at-last-message decision lands (#532), so the tail
  // never flashes before the anchor scroll.
  const [aligning, setAligning] = useState(
    () => openAtLast && !readReadingPosition(machineHub().machineOfThread(id) ?? "", id),
  );
  const [listHeight, setListHeight] = useState(0);
  // Send hold (#649): from the render the outgoing bubble joins until its
  // row is measured (and, on Android, the keyboard has finished closing),
  // the list does not chase the end, so the estimated row height cannot
  // teleport the transcript up and let it fall back. Created during render
  // so maintain-at-end is already off in that first render.
  const keyboardUp = useRef(false);
  const [sendHold, setSendHold] = useState<SendHold | null>(null);
  const [settledSendKey, setSettledSendKey] = useState("");
  const sendHoldRef = useRef<SendHold | null>(null);
  const receivedSendKey = useRef("");
  const [workingSlotFor, setWorkingSlotFor] = useState("");
  if (
    outgoing &&
    outgoing.key !== settledSendKey &&
    sendHold?.key !== outgoing.key
  ) {
    const hold = createSendHold({
      key: outgoing.key,
      now: Date.now(),
      platform: Platform.OS,
      keyboardUp: keyboardUp.current,
    });
    sendHoldRef.current = hold;
    setSendHold(hold);
  }
  const [historyError, setHistoryError] = useState<ProblemModel | "">("");
  const expansions = useRef(new Map<string, boolean>()).current;
  const [expandedTurns, setExpandedTurns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [findOpen, setFindOpen] = useState(false);
  const [findHit, setFindHit] = useState<ThreadFindHit | null>(null);
  const [findQuery, setFindQuery] = useState("");
  const findSaved = useRef<{ topKey: string; following: boolean; moved: boolean } | null>(null);
  const findJumpGeneration = useRef(0);
  // The computer is away: it reconnects by itself, and Try again asks it to now.
  const disconnected = useMemo(
    () => problemFor(Object.assign(new Error(app.error ?? "Disconnected"), { name: "ConnectionClosedError" }), "reach your computer", { machineId: app.activeId ?? undefined }),
    [app.error, app.activeId],
  );
  const projectRows = useMemo(() => createTurnRows(id), [id]);
  // Transcript density (#38): this device's choice applies to the row
  // projection at once; the list keeps its place through its row keys.
  const { density } = useTranscriptDensity();
  // Failed follow-ups stay as bubbles with Retry and Edit until the real message arrives.
  const pendingSent = usePendingSends(id);
  const transcriptBlocks = useMemo(() => withPending(snapshot.blocks, pendingSent), [snapshot.blocks, pendingSent]);
  useEffect(() => settlePending(id, snapshot.blocks), [id, snapshot.blocks]);
  const baseRows = useMemo(
    () => projectRows(transcriptBlocks, expandedTurns, density, snapshot.openingGap),
    [projectRows, transcriptBlocks, expandedTurns, density, snapshot.openingGap],
  );
  const projectOutgoing = useMemo(() => createOutgoingProjection(), [id]);
  const outgoingRows = useMemo(
    () => projectOutgoing(baseRows, outgoing),
    [projectOutgoing, baseRows, outgoing],
  );
  const rows = outgoingRows.rows;
  useEffect(() => {
    if (outgoing && outgoingRows.received) sendMotion.received(outgoing.id);
  }, [outgoing?.id, outgoingRows.received, sendMotion.received]);
  const list = useRef<LegendListRef>(null);
  const userScrolled = useRef(false);
  const historyGate = useMemo(() => createHistoryPagingGate(), [id]);
  const scrollGeometry = useRef({ distance: Infinity, height: 0 });
  const nearEnd = useRef(true);
  useEffect(() => {
    const saved = readReadingPosition(machineHub().machineOfThread(id) ?? "", id);
    setFollowing(!saved);
    setAway(!!saved);
    setAligning(openAtLast && !saved);
    userScrolled.current = false;
    nearEnd.current = !saved;
    sendHoldRef.current = null;
    setSendHold(null);
    setSettledSendKey("");
    expansions.clear();
    setExpandedTurns(new Set());
    setFindOpen(false);
    setFindHit(null);
    setFindQuery("");
    findSaved.current = null;
    findJumpGeneration.current++;
  }, [id, expansions]);
  const toggleWork = useCallback((turnId: string) => {
    userScrolled.current = true;
    setFollowing(false);
    setExpandedTurns((previous) => {
      const next = new Set(previous);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);
  // Jump to a pinned message (#282): page older history in until its row
  // exists, unfold its turn's work if the message sits inside, then scroll
  // it a third of the way down. Following stops, like any deliberate scroll.
  const pinJumpLive = useRef({ rows, snapshot });
  pinJumpLive.current = { rows, snapshot };
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const request = pendingPinJump();
      if (!request || request.threadId !== id) return;
      const { pin, generation } = request;
      for (let pages = 0; pages < 400 && !cancelled; pages++) {
        if (pinRowIndex(pinJumpLive.current.rows, pin) >= 0) break;
        if (pinNeedsExpand(pinJumpLive.current.rows, pin)) {
          setExpandedTurns((previous) => new Set(previous).add(pin.turn_id));
          await new Promise((resolve) => setTimeout(resolve, 60));
          continue;
        }
        if (pinJumpLive.current.snapshot.nextBeforeSeq === null) break;
        const before = pinJumpLive.current.snapshot.blocks.length;
        await loadEarlier(id).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (pinJumpLive.current.snapshot.blocks.length === before) break;
      }
      if (cancelled) return;
      const index = pinRowIndex(pinJumpLive.current.rows, pin);
      clearPinJump(generation);
      if (index < 0) return;
      userScrolled.current = true;
      setFollowing(false);
      requestAnimationFrame(() => list.current?.scrollToIndex({ index, animated: false, viewPosition: 0.33 }));
    };
    void run();
    const unsubscribe = subscribePinJump(() => void run());
    return () => { cancelled = true; unsubscribe(); };
  }, [id]);
  const lists = useLists(null);
  const thread = app.threads.find((t) => t.id === id) ?? snapshot.thread ?? lists.ownerOf(id)?.thread;
  // The thread's own machine: its connection drives loading, paging, the banner and the composer (#245).
  const connection = useThreadConnection(id);
  // Find in thread: the panel searches the whole history on the thread's own
  // machine; picking a result pages it in like a pin jump, unfolds its work
  // or agent group, and highlights its row. Closing returns to the reading
  // place the reader left, unless they scrolled meanwhile. The composer
  // draft is separate state and stays untouched.
  const openFind = useCallback(() => {
    findSaved.current = { topKey: reading.current.topKey, following, moved: false };
    setFindOpen(true);
  }, [following]);
  const closeFind = useCallback(() => {
    findJumpGeneration.current++;
    setFindOpen(false);
    setFindHit(null);
    setFindQuery("");
    Keyboard.dismiss();
    const saved = findSaved.current;
    findSaved.current = null;
    if (!saved || saved.moved) return;
    if (saved.following) {
      setFollowing(true);
      setAway(false);
      nearEnd.current = true;
      requestAnimationFrame(() => list.current?.scrollToEnd({ animated: false }));
      return;
    }
    const index = readingLive.current.rows.findIndex((row) => row.key === saved.topKey);
    if (index >= 0) {
      setFollowing(false);
      requestAnimationFrame(() => list.current?.scrollToIndex({ index, animated: false, viewPosition: 0 }));
    }
  }, []);
  const jumpToFindHit = useCallback((hit: ThreadFindHit, query: string) => {
    setFindHit(hit);
    setFindQuery(query);
    const generation = ++findJumpGeneration.current;
    void (async () => {
      for (let pages = 0; pages < 400 && findJumpGeneration.current === generation; pages++) {
        const rowsNow = pinJumpLive.current.rows;
        if (findRowIndex(rowsNow, hit) >= 0) break;
        const expand = findExpandTurnIds(rowsNow, hit);
        if (expand.length) {
          setExpandedTurns((previous) => new Set([...previous, ...expand]));
          await new Promise((resolve) => setTimeout(resolve, 60));
          continue;
        }
        if (pinJumpLive.current.snapshot.nextBeforeSeq === null) break;
        const before = pinJumpLive.current.snapshot.blocks.length;
        await loadEarlier(id).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (pinJumpLive.current.snapshot.blocks.length === before) break;
      }
      if (findJumpGeneration.current !== generation) return;
      const rowsNow = pinJumpLive.current.rows;
      const index = findRowIndex(rowsNow, hit);
      if (index < 0) return;
      const row = rowsNow[index]!;
      // Reasoning and tool output open with their row when it mounts.
      if (row.kind === "block" && (row.block.kind === "assistant" || row.block.kind === "tool"))
        expansions.set(`${row.block.kind}:${row.block.id}`, true);
      userScrolled.current = true;
      setFollowing(false);
      requestAnimationFrame(() => list.current?.scrollToIndex({ index, animated: false, viewPosition: 0.33 }));
    })();
  }, [id, expansions]);
  // Only a thread with no copy on the phone waits on screen, and only a load slower than 400 ms shows it (#248).
  const syncing = useSyncIndicator(!snapshot.loaded && connection.open);
  // Reading position (#397): remember where the reader left this thread on
  // this device, scoped to the machine/account that owns it, and restore it
  // on return only while the tail is unchanged. Capture runs on scroll and
  // viewability; leaving, backgrounding and unmount flush it to disk.
  const readingScope = machineHub().machineOfThread(id) ?? "";
  const reading = useRef({
    topKey: "",
    geometry: { offsetY: 0, contentHeight: 0, viewportHeight: 0 },
    restoredFor: "",
    restoring: false,
    lastCapture: 0,
  });
  const readingLive = useRef({ rows, snapshot, scope: readingScope, id });
  readingLive.current = { rows, snapshot, scope: readingScope, id };
  const captureReading = useCallback((force = false) => {
    const live = readingLive.current;
    if (!live.scope || !userScrolled.current || reading.current.restoring) return;
    // Scroll samples arrive every frame; the resting place is forced on
    // scroll end, leaving and backgrounding.
    const now = Date.now();
    if (!force && now - reading.current.lastCapture < 250) return;
    reading.current.lastCapture = now;
    const sample = scrollSample(reading.current.geometry);
    // A short-list sample (viewport grew, content shrank) says nothing about
    // where the reader is: keep the saved place and the follow state.
    if (sample === "unscrollable") return;
    if (sample === "at-tail") {
      rememberReadingPosition(live.scope, live.id, null);
      return;
    }
    const index = live.rows.findIndex((row) => row.key === reading.current.topKey);
    if (index < 0 || !live.rows.length) return;
    const anchor = live.rows[index]!;
    const anchorTurnId = anchor.kind === "block" ? anchor.block.turnId : "turnId" in anchor ? anchor.turnId : undefined;
    const context = anchorTurnId
      ? live.rows.find((row) => row.kind === "block" && row.block.kind === "user" && row.block.turnId === anchorTurnId)
      : undefined;
    let offset = 0;
    let fraction = 0;
    try {
      const state = list.current?.getState();
      const top = state?.positionByKey(anchor.key);
      if (state && top !== undefined) {
        offset = Math.max(0, reading.current.geometry.offsetY - top);
        const next = live.rows[index + 1];
        const bottom = next ? state.positionByKey(next.key) : state.contentLength;
        if (bottom !== undefined && bottom > top) fraction = Math.min(1, offset / (bottom - top));
      }
    } catch {
      // Row granularity still restores to the same message.
    }
    rememberReadingPosition(live.scope, live.id, {
      anchorKey: anchor.key,
      anchorTurnId,
      contextKey: context?.key,
      prevKey: live.rows[index - 1]?.key,
      nextKey: live.rows[index + 1]?.key,
      offset,
      fraction,
      tailSeq: live.snapshot.lastSeq,
      tailKey: live.rows[live.rows.length - 1]!.key,
      savedAt: Date.now(),
    });
  }, []);
  const [restoreDeadline, setRestoreDeadline] = useState(false);
  const rowsReady = rows.length > 0;
  const caughtUp = (thread?.last_seq ?? snapshot.thread?.last_seq ?? snapshot.lastSeq) <= snapshot.lastSeq;
  useEffect(() => { setRestoreDeadline(false); }, [id]);
  useEffect(() => {
    const scope = readingScope;
    if (!scope || !snapshot.loaded || !rows.length) return;
    const key = `${scope}\u0000${id}`;
    if (reading.current.restoredFor === key) return;
    const saved = readReadingPosition(scope, id);
    if (!saved) {
      reading.current.restoredFor = key;
      return;
    }
    // Wait for the catch-up so new content that arrived while away is seen
    // before deciding; offline or after a short deadline, decide as-is.
    const listedSeq = thread?.last_seq ?? snapshot.thread?.last_seq ?? snapshot.lastSeq;
    if (connection.open && listedSeq > snapshot.lastSeq && !restoreDeadline) {
      const timer = setTimeout(() => setRestoreDeadline(true), 3000);
      return () => clearTimeout(timer);
    }
    reading.current.restoredFor = key;
    let cancelled = false;
    const run = async () => {
      for (let pages = 0; pages < 400 && !cancelled; pages++) {
        const live = readingLive.current;
        const plan = planRestore(saved, {
          tailSeq: live.snapshot.lastSeq,
          tailKey: live.rows.length ? live.rows[live.rows.length - 1]!.key : "",
          rowKeys: live.rows.map((row) => row.key),
          hasEarlier: live.snapshot.nextBeforeSeq !== null,
        });
        if (plan.kind === "tail") {
          // Stale place: forget it and land at the tail as before.
          rememberReadingPosition(scope, id, null);
          flushReadingPositions();
          setFollowing(true);
          setAway(false);
          nearEnd.current = true;
          return;
        }
        if (plan.kind === "anchor") {
          const index = live.rows.findIndex((row) => row.key === plan.key);
          if (index < 0) return;
          reading.current.restoring = true;
          reading.current.topKey = plan.key;
          setFollowing(false);
          setAway(true);
          nearEnd.current = false;
          // No animation: restoring a place is still, reduced-motion or not.
          await list.current?.scrollToIndex({
            index,
            animated: false,
            viewPosition: 0,
            viewOffset: -plan.offset,
          }).catch(() => undefined);
          // Fine-tune inside the row at its current height, so a larger
          // font or a reflow still lands on the same message.
          try {
            const state = list.current?.getState();
            const top = state?.positionByKey(plan.key);
            if (state && top !== undefined && !cancelled) {
              const next = readingLive.current.rows[index + 1];
              const bottom = next ? state.positionByKey(next.key) : state.contentLength;
              const height = bottom !== undefined && bottom > top ? bottom - top : undefined;
              const desired = top + restoreOffset(plan, height);
              if (Math.abs(desired - state.scroll) > 2)
                await list.current?.scrollToOffset({ offset: desired, animated: false }).catch(() => undefined);
            }
          } catch {
            // The row-level restore above already landed on the message.
          }
          reading.current.restoring = false;
          return;
        }
        // The anchor is still in unloaded history: page it in, reopening
        // folded work for its turn first when that is what hides it.
        setFollowing(false);
        setAway(true);
        nearEnd.current = false;
        const folded = saved.anchorTurnId
          ? live.rows.find((row) => (row.kind === "work" || row.kind === "agents") && row.turnId === saved.anchorTurnId && !row.expanded)
          : undefined;
        if (folded && saved.anchorTurnId) {
          const turnId = saved.anchorTurnId;
          setExpandedTurns((previous) => new Set(previous).add(turnId));
          await new Promise((resolve) => setTimeout(resolve, 60));
          continue;
        }
        if (live.snapshot.nextBeforeSeq === null) return;
        const before = live.snapshot.blocks.length;
        await loadEarlier(id).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (readingLive.current.snapshot.blocks.length === before) return;
      }
    };
    void run();
    return () => {
      // Only leaving this thread cancels a restore in flight; a re-render
      // from paging history in must not strand it half-done.
      if (readingLive.current.id !== id || readingLive.current.scope !== scope) {
        cancelled = true;
        reading.current.restoring = false;
      }
    };
    // Rows and seqs are read live inside run(); this decides once per visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, readingScope, snapshot.loaded, connection.open, restoreDeadline, rowsReady, caughtUp]);

  // Open at your last message (#532): with no saved place (restore wins above)
  // and the setting on, anchor on the last user message when the reply below
  // it is taller than the screen; a short reply stays at the end following.
  const anchoredFor = useRef("");
  const anchorPages = useRef(0);
  useEffect(() => { anchoredFor.current = ""; anchorPages.current = 0; }, [id]);
  useEffect(() => {
    if (!aligning) return;
    const timer = setTimeout(() => { anchoredFor.current = id; setAligning(false); setFollowing(true); }, 1500);
    return () => clearTimeout(timer);
  }, [aligning, id]);
  useEffect(() => {
    if (!openAtLast || !snapshot.loaded || !rows.length || !listHeight) return;
    if (anchoredFor.current === id) return;
    if (userScrolled.current) { anchoredFor.current = id; setAligning(false); return; }
    if (readReadingPosition(readingScope, id)) { anchoredFor.current = id; setAligning(false); return; }
    let index = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (row.kind === "block" && row.block.kind === "user") { index = i; break; }
    }
    if (index < 0 && snapshot.nextBeforeSeq !== null && anchorPages.current < 8) {
      if (!snapshot.loadingEarlier) { anchorPages.current++; void loadEarlier(id).catch(() => undefined); }
      return;
    }
    anchoredFor.current = id;
    setAligning(false);
    if (index < 0) return;
    let replyHeight = (rows.length - index) * 170;
    try {
      const state = list.current?.getState();
      const top = state?.positionByKey(rows[index]!.key);
      if (state && top !== undefined && state.contentLength > top) replyHeight = state.contentLength - top;
    } catch {
      // The row-count estimate still separates a long reply from a short one.
    }
    const decision = openAnchor({ enabled: true, restored: false, replyHeight, viewportHeight: listHeight });
    if (decision !== "last-message") { setFollowing(true); setAway(false); return; }
    setFollowing(false);
    setAway(true);
    nearEnd.current = false;
    requestAnimationFrame(() => list.current?.scrollToIndex({ index, animated: false, viewPosition: 0 }));
  }, [id, openAtLast, snapshot.loaded, snapshot.nextBeforeSeq, snapshot.loadingEarlier, rows, listHeight, readingScope]);
  // Leaving the thread or backgrounding the app keeps the latest place.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background" || next === "inactive") {
        captureReading(true);
        flushReadingPositions();
      }
    });
    return () => {
      sub.remove();
      captureReading(true);
      flushReadingPositions();
    };
  }, [captureReading]);
  // Development builds time a tap on a thread row to the first transcript content (`state/devTiming.ts`).
  useEffect(() => {
    if (snapshot.loaded && snapshot.blocks.length) markThreadContent(id, snapshot.blocks.length);
  }, [id, snapshot.loaded, snapshot.blocks.length]);
  const chat = useNewChat(id);
  const [editPrompt, setEditPrompt] = useState("");
  // The composer holds an edited first message (Edit on the failed banner): its next send replaces
  // the first prompt. Any other send is a follow-up and must keep the first prompt ahead of it.
  const firstEdit = useMemo(() => createFirstMessageEdit(), [id]);
  // What the composer holds now: carried into the chat this one becomes if the daemon makes it under another id.
  const composerText = useRef("");
  const [restoreLines, setRestoreLines] = useState<string[] | undefined>(undefined);
  const [editAttachments, setEditAttachments] = useState<ContentPart[] | undefined>(undefined);
  // The daemon made this chat under its own id (an older daemon ignores ours): follow it.
  useEffect(() => {
    if (!chat?.adoptedId) return;
    // Text typed while the failure showed goes with the chat, never dropped with the old id (#558).
    draftCarry.carry(chat.adoptedId, composerText.current);
    router.replace({ pathname: "/thread/[id]", params: { id: chat.adoptedId } });
  }, [chat?.adoptedId]);
  useEffect(() => {
    const carried = draftCarry.take(id);
    if (carried) setRestoreLines([carried]);
  }, [id]);
  const fileContext = useMemo(() => ({ threadId: id, projectId: thread?.project_id }), [id, thread?.project_id]);
  const queued = app.queue.filter((q) => q.thread_id === id);
  const queuedPaused = app.queueHolds.some((h) => h.thread_id === id);
  const agents = useAgents(thread, snapshot.tasks, { active: focused });
  // Held messages read as incoming bubbles at the transcript's end; the Agents capsule
  // badges the count (and reads "Waiting" when it has nothing else to say).
  const { held, resolved: heldResolved } = useHeldMessages(thread?.id, thread?.last_seq ?? 0);
  const senderName = useSenderName(agents.children);
  const capsule = agentsCapsuleLabel(agents) ?? (held.length ? "Waiting" : null);
  const subagent = isSubagentThread(thread);
  const subagentWorking = !!thread && subagent && subagentThreadPhase(thread) === "working";
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      if (connection.open)
        void ensureThread(id).catch((e) => setError(problemFor(e, "open this conversation", { params: { thread_id: id } })));
      return () => {
        setFocused(false);
        captureReading(true);
        flushReadingPositions();
      };
    }, [id, connection.open]),
  );
  // The shared stopping state (#735): button, menu and /stop all enter it
  // through `stop`, repeats send no second interrupt, and it clears on run
  // end, failure, disconnect, thread change or the timeout.
  const [stopPending, setStopPending] = useState<StopPending | null>(null);
  const stopPendingRef = useRef<StopPending | null>(null);
  const threadRunning = thread?.status === "running" || thread?.status === "awaiting-approval";
  const stopping = stopPendingActive(stopPending, id, threadRunning, Date.now());
  const clearStopping = useCallback(() => {
    stopPendingRef.current = null;
    setStopPending(null);
  }, []);
  useEffect(() => {
    if (!stopPending) return;
    if (!connection.open || !threadRunning || stopPending.threadId !== id) { clearStopping(); return; }
    const timer = setTimeout(clearStopping, Math.max(0, stopPending.requestedAt + STOP_PENDING_TIMEOUT_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [stopPending, connection.open, threadRunning, id, clearStopping]);
  const stop = useCallback(() => {
    const next = requestStopPending(stopPendingRef.current, id, threadRunning, Date.now());
    if (!next.send) return;
    stopPendingRef.current = next.pending;
    setStopPending(next.pending);
    void rpc("threads.interrupt", { thread_id: id }).catch((e) => {
      if (stopPendingRef.current?.threadId === id) clearStopping();
      setError(problemFor(e, "stop the agent", { params: { thread_id: id } }));
    });
  }, [id, threadRunning, clearStopping]);
  const loadGap = useCallback(() => {
    setFollowing(false);
    setHistoryError("");
    void loadEarlier(id).catch((e) => setHistoryError(problemFor(e, "load earlier messages", { params: { thread_id: id } })));
  }, [id]);
  const findRowKey = findHit ? rows[findRowIndex(rows, findHit)]?.key : undefined;
  const renderItem = useCallback(
    ({ item }: { item: TurnRow }) => (
      <View
        style={
          item.key === findRowKey
            ? {
                backgroundColor: colors.accentSoft,
                borderRadius: radius.md,
                marginHorizontal: -space.sm,
                paddingHorizontal: space.sm,
                paddingVertical: space.xs,
                marginVertical: -space.xs,
              }
            : undefined
        }
      >
        <FindHighlightProvider query={item.key === findRowKey ? findQuery : ""}>
          <TranscriptRow
            row={item}
            threadId={id}
            focused={focused}
            expansions={expansions}
            onToggleWork={toggleWork}
            onLoadGap={loadGap}
          />
        </FindHighlightProvider>
      </View>
    ),
    [id, focused, expansions, toggleWork, loadGap, findRowKey, findQuery, colors.accentSoft],
  );
  const jump = useCallback((anchor = false) => {
    userScrolled.current = false;
    // With the setting on, sending moves the anchor to the new message (#532).
    if (anchor && openAtLast) {
      const rowsNow = readingLive.current.rows;
      let index = -1;
      for (let i = rowsNow.length - 1; i >= 0; i--) {
        const row = rowsNow[i]!;
        if (row.kind === "block" && row.block.kind === "user") { index = i; break; }
      }
      if (index >= 0) {
        setFollowing(false);
        setAway(true);
        nearEnd.current = false;
        requestAnimationFrame(() => list.current?.scrollToIndex({ index, animated: false, viewPosition: 0 }));
        return;
      }
    }
    setFollowing(true);
    setAway(false);
    list.current?.scrollToEnd({ animated: false });
  }, [openAtLast]);
  // Release the send hold: one animated scroll settles the bubble (a no-op
  // if the keyboard already uncovered it), unless the reader grabbed the
  // list while it settled. With open-at-last on, the anchor moves to the
  // new message instead, animated the same way.
  const releaseSendHold = useCallback(
    (event: SendHoldEvent) => {
      const current = sendHoldRef.current;
      if (!current) return;
      const step = advanceSendHold(current, event);
      if (step.hold === current) return;
      sendHoldRef.current = step.hold;
      setSendHold(step.hold);
      if (step.hold || !step.settleScroll || userScrolled.current) {
        if (!step.hold) setSettledSendKey(current.key);
        return;
      }
      setSettledSendKey(current.key);
      if (openAtLast) {
        const rowsNow = readingLive.current.rows;
        let index = -1;
        for (let i = rowsNow.length - 1; i >= 0; i--) {
          const row = rowsNow[i]!;
          if (row.kind === "block" && row.block.kind === "user") { index = i; break; }
        }
        if (index >= 0) {
          setFollowing(false);
          setAway(true);
          nearEnd.current = false;
          requestAnimationFrame(() => list.current?.scrollToIndex({ index, animated: true, viewPosition: 0 }));
          return;
        }
      }
      setFollowing(true);
      setAway(false);
      requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
    },
    [openAtLast],
  );
  // A send takes the reader to their message as before, but the scroll
  // itself waits for the hold above; state only arms following here.
  useEffect(() => {
    if (!outgoing) return;
    userScrolled.current = false;
    if (!openAtLast) {
      setFollowing(true);
      setAway(false);
    }
  }, [outgoing?.id, openAtLast]);
  useEffect(() => {
    if (outgoing && outgoingRows.received) receivedSendKey.current = outgoing.key;
  }, [outgoing?.key, outgoingRows.received]);
  // A send that vanishes unreceived was cancelled: give the list back at
  // once, with no settle scroll to a bubble that is gone.
  useEffect(() => {
    if (sendHold && !outgoing && receivedSendKey.current !== sendHold.key)
      releaseSendHold({ type: "cancelled" });
  }, [sendHold, outgoing, releaseSendHold]);
  // The release cap: a missed size or keyboard event must not strand the
  // reader away from the end.
  const sendHoldKey = sendHold?.key;
  useEffect(() => {
    if (!sendHoldKey) return;
    const timer = setTimeout(
      () => releaseSendHold({ type: "tick", now: Date.now() }),
      SEND_HOLD_CAP_MS,
    );
    return () => clearTimeout(timer);
    // Keyed by the hold's identity; a sized step must not extend the cap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendHoldKey]);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", () => {
      keyboardUp.current = true;
    });
    const hide = Keyboard.addListener("keyboardDidHide", () => {
      keyboardUp.current = false;
      releaseSendHold({ type: "keyboard-hidden" });
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [releaseSendHold]);
  // When a turn ends, completed work folds into a single row and the iOS list can
  // strand its native scroll anchor at the top. If the reader was following the
  // output, re-pin them to the end so they land on the final answer, not row one.
  const wasRunning = useRef(false);
  useEffect(() => {
    const running =
      thread?.status === "running" || thread?.status === "awaiting-approval";
    if (wasRunning.current && !running && following && shouldInstantRepin(Platform.OS) && !sendHoldRef.current) jump();
    wasRunning.current = running;
  }, [thread?.status, following, jump]);
  // Rows can still arrive after that (the outside-change warning follows the turn's
  // end); keep a following reader on them instead of leaving them under the bar.
  const lastRow = rows.length ? rowKey(rows[rows.length - 1]!) : "";
  useEffect(() => {
    if (lastRow && following && !wasRunning.current && shouldInstantRepin(Platform.OS) && !sendHoldRef.current) jump();
  }, [lastRow]);
  // A held message arrived (or left) at the end: a following reader keeps seeing the end.
  useEffect(() => {
    if (following && !sendHoldRef.current) requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
  }, [held.length]);
  // The bottom bar grew or shrank (a status strip, the capsule row): a following
  // reader stays on the last line instead of having it slide under the bar.
  useEffect(() => {
    if (following && !sendHoldRef.current) requestAnimationFrame(() => list.current?.scrollToEnd({ animated: false }));
  }, [chrome.bottom]);
  const steeringAttempt = useRef<{ signature: string; id: string } | null>(
    null,
  );
  const steer = useCallback(
    async (message: UserMessage) => {
      const signature = JSON.stringify([id, message]);
      if (steeringAttempt.current?.signature !== signature)
        steeringAttempt.current = { signature, id: randomUUID() };
      const messageId = steeringAttempt.current.id;
      // Name the turn this steer means to join, from the transcript tail
      // already on screen. If it ended in flight, the daemon refuses before
      // recording anything instead of starting a turn ahead of the queued
      // follow-ups; the message then queues behind them, in sent order.
      const expectedTurnId = runningTurnId(snapshot.blocks, snapshot.thread?.status ?? thread?.status);
      try {
        const receipt = await rpc("threads.steer", {
          thread_id: id,
          id: messageId,
          message,
          ...(expectedTurnId ? { expected_turn_id: expectedTurnId } : {}),
        });
        steeringAttempt.current = null;
        jump(true);
        return { threadId: id, messageId: receipt.message_id };
      } catch (e) {
        if (!isSteerTurnEnded(e)) throw e;
        await rpc("queue.add", { thread_id: id, id: messageId, message });
        steeringAttempt.current = null;
        await refresh(threadMachine(id));
        jump(true);
        return undefined;
      }
    },
    [id, jump, snapshot.blocks, snapshot.thread?.status, thread?.status],
  );
  const subagentAttempt = useRef<{ signature: string; id: string } | null>(null);
  const send = useCallback(
    async (message: UserMessage) => {
      // A provider subagent takes messages at its next tool call, not as a turn.
      if (subagent) {
        const signature = JSON.stringify([id, message]);
        if (subagentAttempt.current?.signature !== signature)
          subagentAttempt.current = { signature, id: randomUUID() };
        const result = await rpc("subagents.send", { thread_id: id, id: subagentAttempt.current.id, message });
        if (result.status === "failed")
          throw new Error(result.error ?? "Not delivered: the subagent has finished. Send it to the main conversation instead.");
        subagentAttempt.current = null;
        return;
      }
      // A new chat the daemon has not made yet: an edited first message goes through its create
      // again (same thread id), and a follow-up waits for the create to finish first.
      if (newChats.uncreated(id)) {
        if (newChats.get(id)!.state === "failed" && firstEdit.take()) {
          const messageId = newThreadId();
          const done = await newChats.retry(id, { message, messageId });
          if (done?.state === "failed") throw new Error(done.error);
          return { threadId: id, messageId };
        }
        if (newChats.get(id)!.state === "failed") {
          // A follow-up typed while the failure showed: the first prompt retries first, unchanged,
          // then this message sends behind it below. It never replaces the first prompt.
          const done = await newChats.retry(id);
          if (done?.state === "failed") throw new Error(done.error);
          if (done?.state === "waiting") throw new Error(`${waitingLabel(done.machineName ?? "that machine")}. You can send again once it has the chat.`);
        }
        // Queued for a machine that is away: there is no thread to send into until it takes the chat.
        if (newChats.get(id)!.state === "waiting") throw new Error(`${waitingLabel(newChats.get(id)!.machineName ?? "that machine")}. You can send again once it has the chat.`);
        const done = await newChats.retry(id);
        if (done?.state === "failed") throw new Error(done.error);
      }
      if (
        thread?.status === "running" ||
        thread?.status === "awaiting-approval" ||
        // A follow-up is already waiting and the next turn is still
        // connecting (the thread update lags): queue behind it in order
        // instead of rendering as sent ahead of it.
        queued.length > 0
      ) {
        await rpc("queue.add", { thread_id: id, id: randomUUID(), message });
        await refresh(threadMachine(id));
      } else {
        // A failed send stays in the transcript as a bubble with Retry and Edit.
        const receipt = await sendWithPending(id, message);
        return receipt ? { threadId: id, messageId: receipt.message_id } : undefined;
      }
      jump(true);
    },
    [id, thread?.status, queued.length, jump, subagent],
  );
  useEffect(
    () =>
      onEditPending(id, (message) => {
        setEditPrompt(messageText(message));
        setEditAttachments(messageAttachments(message));
      }),
    [id],
  );
  const earlier = () => {
    setFollowing(false);
    setHistoryError("");
    void loadEarlier(id).catch((e) => setHistoryError(problemFor(e, "load earlier messages", { params: { thread_id: id } })));
  };
  const prefetchEarlier = () => {
    const geometry = scrollGeometry.current;
    if (historyGate.claim(snapshot.nextBeforeSeq, geometry.distance, geometry.height,
      pageSettled && focused && userScrolled.current && !snapshot.loadingEarlier && !historyError && connection.open)) earlier();
  };
  const side = gutter(width);
  // Stable identities so a re-render from a sidebar/inspector toggle does not
  // hand the list new style objects and reset its scroll offset.
  const listContentStyle = useMemo(
    () => ({
      paddingHorizontal: side,
      paddingBottom: chrome.bottom + space.lg,
      paddingTop: chrome.top + space.lg,
      width: "100%" as const,
      maxWidth: CONTENT_MAX_WIDTH,
      alignSelf: "center" as const,
    }),
    [chrome.top, chrome.bottom, side],
  );
  const listIndicatorInsets = useMemo(
    () => ({ top: chrome.top, bottom: chrome.bottom }),
    [chrome.top, chrome.bottom],
  );
  const running = thread?.status === "running" || thread?.status === "awaiting-approval";
  // The working slot joins with the outgoing bubble (or the first running
  // render) and stays while the thread is open (#649), so the indicator
  // fading in and out inside it never changes the content height.
  const workingSlot = workingSlotShown({
    joined: workingSlotFor === id,
    outgoing: !!outgoing,
    running,
  });
  useEffect(() => {
    if (workingSlot && workingSlotFor !== id) setWorkingSlotFor(id);
  }, [workingSlot, workingSlotFor, id]);
  return (
    <ChatFileContext value={fileContext}><HoistedQuestionsContext value={hoistedQuestionIds}><KeyboardAvoidingView
      behavior="padding"
      style={{ flex: 1, flexDirection: "row", backgroundColor: colors.background }}
    >
      <View style={{ flex: 1 }}>
        {!snapshot.loaded ? (
          <View
            style={{ paddingTop: chrome.top + 50, paddingHorizontal: side }}
          >
            {error ? (
              <ProblemState
                problem={error}
                onRetry={() => {
                  setError("");
                  void loadThread(id).catch((e) => setError(problemFor(e, "load this conversation", { params: { thread_id: id } })));
                }}
              />
            ) : (
              syncing && <Working label="Loading conversation" active={focused} />
            )}
          </View>
        ) : (
          <LegendList
            key={id}
            ref={list}
            data={rows}
            keyExtractor={rowKey}
            getItemType={rowType}
            renderItem={renderItem}
            extraData={[focused, findHit ? findHitKey(findHit) : "", findQuery]}
            viewabilityConfig={viewabilityConfig}
            onViewableItemsChanged={({ viewableItems }) => {
              const top = viewableItems
                .filter((item) => item.isViewable)
                .sort((a, b) => a.index - b.index)[0];
              if (top) {
                reading.current.topKey = top.key;
                captureReading();
              }
            }}
            initialScrollAtEnd
            style={{ opacity: aligning ? 0 : 1 }}
            estimatedItemSize={170}
            drawDistance={pageSettled ? 400 : 0}
            recycleItems={false}
            maintainScrollAtEnd={maintainAtEnd(following, sendHold) ? followOptions : false}
            onItemSizeChanged={({ itemKey }) => releaseSendHold({ type: "sized", key: itemKey })}
            maintainScrollAtEndThreshold={0.05}
            // iOS keeps a native anchor across mounting transactions. Toggling
            // it during a drag changes native child retention and can reuse a
            // stale virtual-list anchor, sending the scroll offset to the top.
            maintainVisibleContentPosition={
              Platform.OS === "ios" || !following || sendHold ? anchorOptions : false
            }
            contentInsetAdjustmentBehavior="never"
            scrollIndicatorInsets={listIndicatorInsets}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={listContentStyle}
            onScrollBeginDrag={() => {
              if (findSaved.current) findSaved.current.moved = true;
              // Reading the transcript yields the screen to it: the question
              // sheet collapses to its bar and the keyboard drops (#599).
              if (questionIds.length) setQuestionCollapseSignal((n) => n + 1);
              userScrolled.current = true;
              setFollowing(false);
              prefetchEarlier();
            }}
            onScrollEndDrag={() => {
              // nearEnd only moves on scrollable samples, so a short-list
              // sample cannot re-arm follow-to-bottom here either.
              setFollowing(nearEnd.current);
              captureReading(true);
            }}
            onMomentumScrollEnd={() => {
              setFollowing(nearEnd.current);
              captureReading(true);
            }}
            onScroll={(e) => {
              const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
              scrollY.set(contentOffset.y);
              scrollGeometry.current = { distance: contentOffset.y, height: layoutMeasurement.height };
              reading.current.geometry = {
                offsetY: contentOffset.y,
                contentHeight: contentSize.height,
                viewportHeight: layoutMeasurement.height,
              };
              if (!userScrolled.current) return;
              prefetchEarlier();
              const sample = scrollSample(reading.current.geometry);
              // A late short-list sample (viewport grew, content reflowed or
              // shrank) must not flip a reader who scrolled up into
              // follow-to-bottom or hide the jump control.
              if (sample === "unscrollable") return;
              nearEnd.current = sample === "at-tail";
              if (sample === "away") setFollowing(false);
              setAway(sample === "away");
              captureReading();
            }}
            scrollEventThrottle={16}
            onLayout={(event) => { scrollGeometry.current.height = event.nativeEvent.layout.height; setListHeight(event.nativeEvent.layout.height); }}
            onStartReached={({ distanceFromStart }) => {
              scrollGeometry.current.distance = distanceFromStart;
              prefetchEarlier();
            }}
            onStartReachedThreshold={HISTORY_PREFETCH_SCREENS}
            ListHeaderComponent={
              snapshot.nextBeforeSeq !== null ? (
                <View style={{ paddingVertical: 12, minHeight: 44 }}>
                  {historyError ? <ErrorBanner error={historyError} onRetry={earlier} /> :
                    snapshot.loadingEarlier ? (
                      <T variant="footnote" tone="secondary" accessibilityLiveRegion="polite">
                        Loading earlier messages…
                      </T>
                    ) : null}
                </View>
              ) : subagent && thread ? (
                <SubagentDivider thread={thread} />
              ) : thread?.quoted_from ? (
                <QuotedFromDivider thread={thread} />
              ) : null
            }
            ListEmptyComponent={
              <Empty
                title="A clean slate."
                detail="Tell your agent what you want to work on."
              />
            }
            ListFooterComponent={
              <View style={{ gap: 16 }}>
                {subagent && thread && <SubagentEndRow thread={thread} />}
                {chat?.state === "failed" && (
                  <NewChatFailed chat={chat} onEdit={() => { firstEdit.begin(); setEditPrompt(messageText(chat.message)); setEditAttachments(messageAttachments(chat.message)); }} />
                )}
                <ErrorBanner
                  error={error}
                  onRetry={() => {
                    setError("");
                    void loadThread(id).catch((e) => setError(problemFor(e, "load this conversation", { params: { thread_id: id } })));
                  }}
                />
                {snapshot.pendingApprovals
                  .filter(
                    (a) =>
                      !isQuestionApproval(a) &&
                      !snapshot.blocks.some(
                        (b) =>
                          b.kind === "approval" && b.approval.id === a.id,
                      ),
                  )
                  .map((a) => (
                    <ApprovalPanel key={a.id} approval={a} />
                  ))}
                <ThreadPanels thread={thread} />
                <HeldBubbles held={held} senderName={senderName} onResolved={heldResolved} />
                {workingSlot && !subagent && (
                  <View style={{ height: 48, justifyContent: "center" }}>
                    {running && (
                    <Animated.View
                      entering={FadeIn.duration(DURATION.enter)}
                      exiting={FadeOut.duration(DURATION.exit)}
                    >
                    <Working
                      label={
                        chat?.state === "waiting"
                          ? waitingLabel(chat.machineName ?? "that machine")
                          : chat?.worktree && chat.state === "creating"
                          ? PREPARING_WORKTREE
                          : snapshot.pendingApprovals.length || thread?.status === "awaiting-approval"
                            ? "Waiting for your approval"
                            : snapshot.pendingQuestions?.length
                              ? "Waiting for your answer"
                              : "Working on it"
                      }
                      active={focused}
                    />
                    </Animated.View>
                    )}
                  </View>
                )}
              </View>
            }
          />
        )}
        <ChromeBar edge="top" scrollY={scrollY}>
          <ThreadHeader thread={thread} threadId={id} onFind={openFind} />
          {!connection.open && connection.phase !== "settling" && (
            <View style={{ paddingHorizontal: side, paddingBottom: space.sm }}>
              {connection.status === "connecting" || connection.status === "reconnecting" ? (
                <ErrorBanner error={`Reconnecting to ${connection.name}…`} />
              ) : (
                <ErrorBanner
                  error={connection.remote ? `${connection.name} is offline. This conversation is read-only until it is back.` : disconnected}
                  onRetry={() => {
                    if (connection.remote && connection.machineId) void machineHub().retry(connection.machineId).catch(() => {});
                    else connect(app.activeId);
                  }}
                />
              )}
            </View>
          )}
        </ChromeBar>
        {findOpen && (
          <View
            pointerEvents="box-none"
            style={{ position: "absolute", top: chrome.top + space.sm, start: 0, end: 0, zIndex: 20 }}
          >
            <FindInThread
              threadId={id}
              machineName={connection.name}
              machineOpen={connection.open}
              onJump={jumpToFindHit}
              onClose={closeFind}
            />
          </View>
        )}
        {away && <JumpToLatest bottom={chrome.bottom} onPress={jump} />}
        <ChromeBar edge="bottom">
          <View
            style={{
              width: "100%",
              maxWidth: CONTENT_MAX_WIDTH,
              alignSelf: "center",
              paddingTop: space.sm,
            }}
          >
            <View style={{ paddingHorizontal: side, gap: space.sm }}>
              {questionIds.length > 0 && (
                <QuestionSheet key={id} questionIds={questionIds} collapseSignal={questionCollapseSignal}>
                  {questionApprovals.map((a) => (
                    <ApprovalPanel key={a.id} approval={a} />
                  ))}
                  {snapshot.pendingQuestions?.map((q) => (
                    <AsyncQuestions key={q.id} request={q} threadId={id} />
                  ))}
                </QuestionSheet>
              )}
              <ChildThreadBar thread={thread} />
              <MoveBanner thread={thread} />
              <ExpiredAnswersBanner threadId={id} blocks={snapshot.blocks} onRestore={setRestoreLines} />
              <InboundBanner thread={thread} />
              {(capsule || queued.length > 0) && (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  {capsule && (
                    <AgentsCapsule
                      label={capsule}
                      running={agents.runningAgents + agents.runningProcesses > 0}
                      waiting={held.length}
                      onPress={() => (wide ? openInspector("tasks") : openAgents(id, held.length ? "agents" : undefined))}
                    />
                  )}
                  <View style={{ flex: 1 }} />
                  {queued.length > 0 && <QueuedCapsule threadId={id} count={queued.length} paused={queuedPaused} pausedCount={queued.filter((q) => q.paused).length} />}
                </View>
              )}
            </View>
            {thread?.status === "archived" && !isChildThread(thread) && !thread.moved ? (
              <ArchivedBar threadId={id} disabled={!connection.open} />
            ) : (
              <Composer
                thread={thread}
                onSteer={thread && !subagent && canSteer(thread.provider) ? steer : undefined}
                disabled={
                  !connection.open ||
                  !snapshot.loaded ||
                  thread?.status === "archived" ||
                  !!thread?.moved ||
                  !!thread?.inbound ||
                  !!thread?.read_only ||
                  (subagent && !subagentWorking)
                }
                placeholder={
                  thread?.read_only && !thread?.subagent
                    ? "This thread is read-only. It can no longer be continued."
                    : thread?.inbound
                    ? "This thread only records tool calls from another machine"
                    : thread?.moved
                    ? "This thread is moving or has moved to another machine"
                    : subagent
                    ? subagentWorking
                      ? "Message this subagent…"
                      : "This subagent has finished"
                    : undefined
                }
                onStop={subagent ? undefined : stop}
                stopping={stopping}
                onSend={send}
                prompt={editPrompt}
                promptAttachments={editAttachments}
                onPromptConsumed={() => { setEditPrompt(""); setEditAttachments(undefined); }}
                restoreLines={restoreLines}
                onRestoreConsumed={() => setRestoreLines(undefined)}
                onTextChange={(text) => { composerText.current = text; }}
                onTyped={(text) => firstEdit.typed(text)}
              />
            )}
          </View>
        </ChromeBar>
      </View>
      <InspectorColumn threadId={id} />
    </KeyboardAvoidingView></HoistedQuestionsContext></ChatFileContext>
  );
}

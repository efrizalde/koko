import { LoadingPlaceholder } from "../../src/ui/MagicLoading";
import { createHistoryPagingGate, HISTORY_PREFETCH_SCREENS, openAnchor } from "../../../../packages/koko-client/src/historyPaging";
import { useOpenAtLastMessage } from "../../src/state/openAtLast";
import { canSteer, isSteerTurnEnded, runningTurnId } from "../../../../packages/koko-client/src/steering";
import { requestStopPending, stopPendingActive, STOP_PENDING_TIMEOUT_MS, type StopPending } from "../../../../packages/koko-client/src/stopPending";
import { isChildThread, isSubagentThread, subagentThreadPhase } from "../../../../packages/koko-client/src/subagents";
import { ChatFileContext } from "../../src/state/chatFileContext";
import { createFirstMessageEdit } from "../../src/state/failedChatDraftModel";
import { carryAdoptedDraft } from "../../src/state/movedDraft";
import type { DraftSnapshot } from "../../src/state/movedDraftModel";
import { randomUUID } from "expo-crypto";
import {
  LegendList,
  type LegendListRef,
} from "@legendapp/list/react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Keyboard, Platform, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated, { FadeIn, FadeOut, useSharedValue } from "react-native-reanimated";
import { ApprovalPanel, AsyncQuestions, isQuestionApproval } from "../../src/features/Approvals";
import { HoistedQuestionsContext, QuestionSheet } from "../../src/features/QuestionSheet";
import { ProjectContextRow } from "../../src/features/ProjectContextRow";
import { Composer } from "../../src/features/Composer";
import { AgentBrowserBar } from "../../src/features/AgentBrowserBar";
import { ArchivedBar } from "../../src/features/ArchivedBar";
import { InspectorColumn } from "../../src/features/Inspector";
import { TranscriptRow } from "../../src/features/Transcript";
import { ThreadPanels } from "../../src/features/ThreadPanels";
import { QuotedFromDivider, SubagentDivider, SubagentEndRow } from "../../src/features/SubagentDividers";
import { onEditPending, sendWithPending, settlePending, usePendingSends, withPending } from "../../src/state/pendingSends";
import { ThreadGoalBar } from "../../src/features/ThreadGoal";
import { AgentsCapsule, openAgents, useAgents } from "../../src/features/AgentsSheet";
import { openSwarm, SwarmCapsule } from "../../src/features/SwarmBoard";
import { useSwarm } from "../../src/state/useSwarm";
import { parseSwarmBoardCommand, swarmChipLabel, swarmHasWorking } from "../../../../packages/koko-client/src/swarm";
import { agentsCapsuleLabel } from "../../src/state/agents";
import { HeldBubbles, useHeldMessages, useSenderName } from "../../src/features/HeldMessages";
import { ChildThreadBar } from "../../src/features/ChildThreadBar";
import { SideChatBar } from "../../src/features/SideChatBar";
import { CompareBar } from "../../src/features/CompareBar";
import { DamagedBanner } from "../../src/features/DamagedBanner";
import { THREAD_PROBLEM_TITLE, threadHasProblem } from "../../../../packages/koko-client/src/threadProblem";
import { InboundBanner } from "../../src/features/InboundBanner";
import { SnoozeBanner } from "../../src/features/SnoozeBanner";
import { MoveBanner } from "../../src/features/MoveBanner";
import { ExpiredAnswersBanner } from "../../src/features/ExpiredAnswers";
import { clearQuestionRestore, usePendingQuestionRestore } from "../../src/state/questionDrafts";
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
  useNewChat,
  useThread,
  useThreadConnection,
  listedThread,
  supportsPalJoin,
  warmPressedThread,
} from "../../src/state/runtime";
import { usePalForThread } from "../../src/state/pals";
import { modelChosen, palPlaceholder } from "../../src/state/palsModel";
import { PalAvatar } from "../../src/features/Pals";
import type { ProblemModel } from "../../src/state/problems";
import { ProblemState } from "../../src/ui/Problem";
import { useLists } from "../../src/state/useLists";
import { markThreadContent } from "../../src/state/devTiming";

import { NEW_CHAT_FAILED, type NewChat } from "../../../../packages/koko-client/src/newChat";
import { partToken } from "../../../../packages/koko-client/src/composerTokens";
import { newThreadId } from "../../src/state/ids";
import {
  createTurnRows,
  type TurnRow,
} from "../../src/state/turnRows";
import { useTranscriptDensity } from "../../src/state/transcriptDensity";
import { clearPinJump, jumpFallbackRowIndex, jumpTurnId, pendingPinJump, pinNeedsExpand, pinRowIndex, subscribePinJump } from "../../src/state/pins";
import { showToast } from "../../src/ui/Toast";
import { FindInThread } from "../../src/features/FindInThread";
import { FindHighlightProvider } from "../../src/ui/FindHighlight";
import { findExpandTurnIds, findHitKey, findRowIndex, pendingSentEntries, sentEntries, type SentEntry } from "../../src/state/findModel";
import type { ThreadFindHit } from "../../src/state/protocol";
import { flushReadingPositions, readReadingPosition, rememberReadingPosition } from "../../src/state/readingPosition";
import { planRestore, restoreOffset, scrollSample } from "../../src/state/readingPositionModel";
import type { ContentPart, Thread, UserMessage } from "../../src/state/protocol";
import { isInlinePart } from "../../src/state/inlineMessage";
import { DURATION } from "../../src/components/liquid/motion";
import { ChromeBar, ChromeProvider, useChromeInsets } from "../../src/ui/ChromeBar";
import { usePageSettled } from "../../src/ui/usePageSettled";
import { PalHeartbeatCard } from "../../src/features/Heartbeat";
import { ThreadHeader } from "../../src/features/ThreadHeader";
import {
  Empty,
  ErrorBanner,
  Icon,
  Button,
  IconButton,
  T,
  Tap,
} from "../../src/ui/primitives";
import { CONTENT_MAX_WIDTH, gutter, radius, space, useTheme } from "../../src/ui/theme";
import { PREPARING_WORKTREE } from "../../../../packages/koko-client/src/newChat";
import { waitingLabel } from "../../../../packages/koko-client/src/pendingSends";
import { sessionProgressLabel } from "../../../../packages/koko-client/src/sessionProgress";
import { followThreadSessionProgress, useSessionProgress } from "../../src/state/sessionProgress";
import { ProviderMark } from "../../src/ui/ProviderMark";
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

function ConversationSkeleton() {
  const { colors } = useTheme();
  return (
    <LoadingPlaceholder label="Loading conversation">
      <View style={{ gap: 12 }}>
        <View style={{ alignSelf: "flex-end", width: "66%", height: 54, borderRadius: 20, backgroundColor: colors.raised }} />
        {[86, 96, 58, 78, 90, 40].map((width, i) => (
          <View key={width} style={{ width: `${width}%`, marginTop: i % 3 === 0 ? 18 : 0, height: 13, borderRadius: 7, backgroundColor: colors.raised }} />
        ))}
      </View>
    </LoadingPlaceholder>
  );
}

// Give the native stack a small first commit before mounting the transcript,
// composer, inspector and their subscriptions. No network or transition-end gate.
function FeedArrival({ id }: { id: string }) {
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      warmPressedThread(id);
      startTransition(() => setReady(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [id]);
  if (ready) return <ThreadScreenBody instantFeed={Platform.OS === "android"} />;
  return (
    <SafeAreaView edges={["top"]} style={{ flex: 1, backgroundColor: colors.background }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm, paddingVertical: 6 }}>
        <IconButton name="chevron.left" label="Back"
          onPress={() => router.canGoBack() ? router.back() : router.replace("/")} />
        <T variant="headline" numberOfLines={1} style={{ flex: 1, marginHorizontal: space.sm }}>
          {listedThread(id)?.title || "Thread"}
        </T>
      </View>
      <View style={{ paddingTop: 50, paddingHorizontal: gutter(width) }}>
        <ConversationSkeleton />
      </View>
    </SafeAreaView>
  );
}

export default function ThreadScreen() {
  const { id, fromFeed, created } = useLocalSearchParams<{ id: string; fromFeed?: string; created?: string }>();
  return (
    <ChromeProvider>
      {fromFeed === "1" && created !== "1" ? <FeedArrival key={id} id={id} /> : <ThreadScreenBody />}
    </ChromeProvider>
  );
}

function ThreadScreenBody({ instantFeed = false }: { instantFeed?: boolean }) {
  const { id, created } = useLocalSearchParams<{ id: string; created?: string }>();
  // Android push: the first frame draws chrome plus the first screenful
  // from the phone's copies. Rows past that and older transcript pages
  // wait until the slide lands. A just-created thread arrives instantly
  // (the send flight is its transition), so it starts settled.
  const pageSettled = usePageSettled(instantFeed || created === "1" ? "instant" : "push");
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
  // Jump to a pinned message (#282), or to a saved excerpt's message by seq
  // (#312): page older history in until its row exists, unfold its turn's
  // work if the message sits inside, then scroll it a third of the way down.
  // Following stops, like any deliberate scroll.
  const pinJumpLive = useRef({ rows, snapshot });
  pinJumpLive.current = { rows, snapshot };
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const request = pendingPinJump();
      if (!request || request.threadId !== id) return;
      const { pin, generation } = request;
      const triedExpand = new Set<string>();
      for (let pages = 0; pages < 400 && !cancelled; pages++) {
        if (pinRowIndex(pinJumpLive.current.rows, pin) >= 0) break;
        // Opening a saved link can land here before the thread loads: wait
        // for its first page instead of dropping the jump.
        if (!pinJumpLive.current.snapshot.loaded) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          continue;
        }
        const turnId = pin.message_id
          ? pinNeedsExpand(pinJumpLive.current.rows, pin)
            ? pin.turn_id
            : undefined
          : jumpTurnId(pinJumpLive.current.snapshot.blocks, pin);
        if (turnId && !triedExpand.has(turnId)) {
          triedExpand.add(turnId);
          setExpandedTurns((previous) => new Set(previous).add(turnId));
          await new Promise((resolve) => setTimeout(resolve, 60));
          continue;
        }
        // The excerpt block is loaded but its row stays hidden: land on its
        // turn below instead of paging the rest of the history in.
        if (!pin.message_id && turnId) break;
        if (pinJumpLive.current.snapshot.nextBeforeSeq === null) break;
        const before = pinJumpLive.current.snapshot.blocks.length;
        await loadEarlier(id).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (pinJumpLive.current.snapshot.blocks.length === before) break;
      }
      if (cancelled) return;
      let index = pinRowIndex(pinJumpLive.current.rows, pin);
      if (index < 0 && !pin.message_id)
        index = jumpFallbackRowIndex(pinJumpLive.current.rows, pinJumpLive.current.snapshot.blocks, pin);
      clearPinJump(generation);
      if (index < 0) {
        // Paged to the start and still absent: the source is gone (deleted or
        // rewound away). Say so instead of leaving a dead click (#312). Only
        // once that is proven, never while history is still unloaded.
        if (!pin.message_id && pinJumpLive.current.snapshot.loaded && pinJumpLive.current.snapshot.nextBeforeSeq === null)
          showToast("Source gone. That message is no longer in this thread.");
        return;
      }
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
  const pal = usePalForThread(id);
  // The thread's own machine: its connection drives loading, paging, the banner and the composer (#245).
  const connection = useThreadConnection(id);
  // Find in thread: the panel searches the whole history on the thread's own
  // machine; picking a result pages it in like a pin jump, unfolds its work
  // or agent group, and highlights its row. Closing returns to the reading
  // place the reader left, unless they picked a result, tapped a sent
  // message, or scrolled meanwhile. The composer
  // draft is separate state and stays untouched.
  const [findTopRow, setFindTopRow] = useState(0);
  const openFind = useCallback(() => {
    findSaved.current = { topKey: reading.current.topKey, following, moved: false };
    const top = readingLive.current.rows.findIndex((row) => row.key === reading.current.topKey);
    setFindTopRow(top >= 0 ? top : readingLive.current.rows.length - 1);
    setFindOpen(true);
  }, [following]);
  const jumpToSent = useCallback((entry: SentEntry) => {
    if (findSaved.current) findSaved.current.moved = true;
    userScrolled.current = true;
    setFollowing(false);
    requestAnimationFrame(() => list.current?.scrollToIndex({ index: entry.rowIndex, animated: false, viewPosition: 0.33 }));
  }, []);
  const jumpToPending = useCallback((entry: SentEntry) => {
    // Queued rows open the queue sheet; held rows land on the held bubbles
    // at the transcript end. Either way closing find stays where this went.
    if (findSaved.current) findSaved.current.moved = true;
    if (entry.pending === "queued") {
      router.push({ pathname: "/queued", params: { threadId: id } });
      return;
    }
    userScrolled.current = true;
    setFollowing(false);
    requestAnimationFrame(() => list.current?.scrollToEnd({ animated: false }));
  }, [id]);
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
    // A deliberate pick stays put on close, same as a sent-message tap.
    if (findSaved.current) findSaved.current.moved = true;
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
  const showSkeleton = !snapshot.loaded && connection.open;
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
  const composerDraft = useRef<DraftSnapshot>({ text: "", attachments: [], foldedPastes: [], selectedParts: [] });
  const [restoreLines, setRestoreLines] = useState<string[] | undefined>(undefined);
  const [editAttachments, setEditAttachments] = useState<ContentPart[] | undefined>(undefined);
  // The daemon made this chat under its own id (an older daemon ignores ours): follow it.
  useEffect(() => {
    if (!chat?.adoptedId) return;
    // The whole draft typed while the failure showed goes with the chat,
    // attachments and quote chips included, never dropped with the old id (#558).
    carryAdoptedDraft(id, chat.adoptedId, composerDraft.current);
    router.replace({ pathname: "/thread/[id]", params: { id: chat.adoptedId } });
  }, [chat?.adoptedId]);
  // A declined question's typed answer comes back as an unsent composer draft.
  const pendingRestore = usePendingQuestionRestore(id);
  useEffect(() => {
    if (!pendingRestore?.length) return;
    setRestoreLines((current) => (current?.length ? [...current, ...pendingRestore] : pendingRestore));
    clearQuestionRestore(id);
  }, [id, pendingRestore]);
  const fileContext = useMemo(() => ({ threadId: id, projectId: thread?.project_id }), [id, thread?.project_id]);
  const queued = app.queue.filter((q) => q.thread_id === id);
  const queuedPaused = app.queueHolds.some((h) => h.thread_id === id);
  const agents = useAgents(thread, snapshot.tasks, { active: focused });
  const swarmState = useSwarm(thread, { active: focused && thread?.provider.kind === "antigravity" });
  const swarmLabel = swarmState.swarm ? swarmChipLabel(swarmState.swarm) : null;
  // Held messages read as incoming bubbles at the transcript's end; the Agents capsule
  // badges the count (and reads "Waiting" when it has nothing else to say).
  const { held, resolved: heldResolved } = useHeldMessages(thread?.id, thread?.last_seq ?? 0);
  const senderName = useSenderName(agents.children);
  const capsule = agentsCapsuleLabel(agents) ?? (held.length ? "Waiting" : null);
  const subagent = isSubagentThread(thread);
  const subagentWorking = !!thread && subagent && subagentThreadPhase(thread) === "working";
  // The spoken blocked reason stays separate from the visual placeholder:
  // a working subagent placeholder invites a message, so it must not ride
  // the input name as if it explained a block.
  // The computer refuses a Pal with no model; say so and open its setting. The composer's picker stays hidden.
  const palNeedsModel = !!pal && !modelChosen(pal.profile.capabilities?.model);
  const composerBlockedReason = threadHasProblem(thread)
    ? THREAD_PROBLEM_TITLE
    : palNeedsModel
      ? "Choose a model first"
      : thread?.read_only && !thread?.subagent
      ? "This thread is read-only. It can no longer be continued."
      : thread?.inbound
        ? "This thread only records tool calls from another machine"
        : thread?.moved
          ? "This thread is moving or has moved to another machine"
          : subagent && !subagentWorking
            ? "This subagent has finished"
            : undefined;
  const palJoins = !!pal && supportsPalJoin(id);
  const composerPlaceholder =
    composerBlockedReason ??
    (subagentWorking
      ? "Message this subagent…"
      : pal
        ? palPlaceholder(pal.profile.name, !palJoins && (thread?.status === "running" || thread?.status === "awaiting-approval"))
        : undefined);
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
    // The transcript this Stop was tapped on: a clear from another device after it makes the stop stale.
    void rpc("threads.interrupt", { thread_id: id, seen_through: snapshot.loaded ? snapshot.lastSeq : undefined }).catch((e) => {
      if (stopPendingRef.current?.threadId === id) clearStopping();
      setError(problemFor(e, "stop the agent", { params: { thread_id: id } }));
    });
  }, [id, threadRunning, clearStopping, snapshot.loaded, snapshot.lastSeq]);
  const loadGap = useCallback(() => {
    setFollowing(false);
    setHistoryError("");
    void loadEarlier(id).catch((e) => setHistoryError(problemFor(e, "load earlier messages", { params: { thread_id: id } })));
  }, [id]);
  const findRowKey = findHit ? rows[findRowIndex(rows, findHit)]?.key : undefined;
  // Row wrapper stays a native view (collapsable false) so a fade-in card
  // inside it keeps its place when a layout move lands before its first frame.
  const renderItem = useCallback(
    ({ item }: { item: TurnRow }) => (
      <View
        collapsable={false}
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
      // Exact `/swarm board` opens the Swarm view locally; `/swarm <prompt>` passes through untouched.
      if (
        !subagent &&
        thread?.provider.kind === "antigravity" &&
        message.parts.length === 1 &&
        message.parts[0]?.type === "text" &&
        parseSwarmBoardCommand(message.parts[0].text)
      ) {
        if (wide && !pal) openInspector("swarm");
        else openSwarm(id);
        return undefined;
      }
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
    [id, thread?.status, thread?.provider.kind, queued.length, jump, subagent, wide, pal, openInspector],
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
  const sessionStartup = useSessionProgress(running ? id : null);
  useEffect(() => followThreadSessionProgress(id), [id]);
  const startup =
    sessionStartup &&
    chat?.state !== "waiting" &&
    !(chat?.worktree && chat.state === "creating") &&
    !snapshot.pendingApprovals.length &&
    thread?.status !== "awaiting-approval" &&
    !snapshot.pendingQuestions?.length
      ? sessionStartup
      : undefined;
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
              showSkeleton && <ConversationSkeleton />
            )}
          </View>
        ) : (
          <Animated.View style={{ flex: 1 }} entering={FadeIn.duration(180)}>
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
              pal ? (
                <View style={{ alignItems: "center", gap: space.sm, padding: space.xl }}>
                  <PalAvatar pal={pal} size={72} />
                  <T variant="title" style={{ textAlign: "center" }}>{pal.profile.name}</T>
                  {pal.profile.description.trim() ? (
                    <T variant="subhead" tone="secondary" style={{ textAlign: "center" }}>{pal.profile.description.trim()}</T>
                  ) : null}
                </View>
              ) : (
                <Empty
                  title="A clean slate."
                  detail="Tell your agent what you want to work on."
                />
              )
            }
            ListFooterComponent={
              // Footer stays a native view (collapsable false) so its fade-in
              // approval and working cards keep their place on Android.
              <View collapsable={false} style={{ gap: 16 }}>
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
                      leading={
                        startup ? (
                          <ProviderMark kind={startup.provider} size={15} />
                        ) : undefined
                      }
                      label={
                        startup
                          ? sessionProgressLabel(startup)
                          : chat?.state === "waiting"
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
          </Animated.View>
        )}
        <ChromeBar edge="top" scrollY={scrollY} style={{ backgroundColor: colors.background }}>
          <ThreadHeader thread={thread} threadId={id} onFind={openFind} />
          {!thread?.subagent && <ThreadGoalBar threadId={id} />}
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
              historySeq={snapshot.lastSeq}
              onJump={jumpToFindHit}
              onClose={closeFind}
              sent={sentEntries(rows)}
              pending={pendingSentEntries(queued, held, senderName)}
              topRowIndex={findTopRow}
              hasEarlier={snapshot.nextBeforeSeq !== null}
              loadingEarlier={snapshot.loadingEarlier}
              onLoadEarlier={() => void loadEarlier(id).catch((e) => setHistoryError(problemFor(e, "load earlier messages", { params: { thread_id: id } })))}
              onJumpSent={jumpToSent}
              onJumpPending={jumpToPending}
            />
          </View>
        )}
        {away && <JumpToLatest bottom={chrome.bottom} onPress={jump} />}
        <ChromeBar edge="bottom" floatingControls>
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
              {palNeedsModel && pal && (
                <Button role="prominent" onPress={() => router.push({ pathname: "/pal-model", params: { palId: pal.id } })}>
                  {`Choose a model for ${pal.profile.name}`}
                </Button>
              )}
              <ChildThreadBar thread={thread} />
              <SideChatBar thread={thread} />
              <CompareBar thread={thread} />
              <MoveBanner thread={thread} />
              <ExpiredAnswersBanner threadId={id} blocks={snapshot.blocks} onRestore={setRestoreLines} />
              <InboundBanner thread={thread} />
              <DamagedBanner thread={thread} />
              <SnoozeBanner thread={thread} />
              <AgentBrowserBar thread={thread} blocks={snapshot.blocks} />
              {(capsule || swarmLabel || queued.length > 0) && (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  {capsule && (
                    <AgentsCapsule
                      label={capsule}
                      running={agents.runningAgents + agents.runningProcesses > 0}
                      waiting={held.length}
                      onPress={() => (wide && !pal ? openInspector("tasks") : openAgents(id, held.length ? "agents" : undefined))}
                    />
                  )}
                  {swarmLabel && (
                    <SwarmCapsule
                      label={swarmLabel}
                      working={swarmHasWorking(swarmState.swarm)}
                      onPress={() => (wide && !pal ? openInspector("swarm") : openSwarm(id))}
                    />
                  )}
                  <View style={{ flex: 1 }} />
                  {queued.length > 0 && <QueuedCapsule threadId={id} count={queued.length} paused={queuedPaused} pausedCount={queued.filter((q) => q.paused).length} />}
                </View>
              )}
              {!pal && thread && threadRunning && (
                <ProjectContextRow
                  project={lists.projectLabelOf(thread)}
                  workspace={thread.worktree?.branch || (lists.projectOf(thread)?.is_git ? "This checkout" : undefined)}
                  onDetails={() => router.push({ pathname: "/workspace", params: { threadId: id, tab: "More" } })}
                />
              )}
            </View>
            {!threadHasProblem(thread) && thread?.status === "idle" && <PalHeartbeatCard threadId={id} />}
            {thread?.status === "archived" && !isChildThread(thread) && !thread.moved ? (
              <ArchivedBar threadId={id} disabled={!connection.open} />
            ) : (
              <Composer
                thread={thread}
                onSteer={thread && !subagent && !pal && canSteer(thread.provider) ? steer : undefined}
                chatOnly={!!pal}
                disabled={
                  !connection.open ||
                  !snapshot.loaded ||
                  thread?.status === "archived" ||
                  threadHasProblem(thread) ||
                  !!thread?.moved ||
                  !!thread?.inbound ||
                  !!thread?.read_only ||
                  palNeedsModel ||
                  (subagent && !subagentWorking)
                }
                placeholder={composerPlaceholder}
                blockedReason={composerBlockedReason}
                onStop={subagent ? undefined : stop}
                stopping={stopping}
                onSend={send}
                prompt={editPrompt}
                promptAttachments={editAttachments}
                onPromptConsumed={() => { setEditPrompt(""); setEditAttachments(undefined); }}
                restoreLines={restoreLines}
                onRestoreConsumed={() => setRestoreLines(undefined)}
                onDraftChange={(draft) => { composerDraft.current = draft; }}
                onTyped={(text) => firstEdit.typed(text)}
              />
            )}
          </View>
        </ChromeBar>
      </View>
      {!pal && <InspectorColumn threadId={id} />}
    </KeyboardAvoidingView></HoistedQuestionsContext></ChatFileContext>
  );
}

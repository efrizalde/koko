import { ProjectMark } from "./ProjectMark";
import { router, useNavigation } from "expo-router";
import { ApprovalPanel, AsyncQuestions } from "../Approvals";
import { secretRequestInput } from "../../../../../packages/koko-client/src/secretRequest";
import { useGeneratedReplies } from "../../state/useGeneratedReplies";
import { recordReplyStyleText } from "../../state/replySuggestions";
// A thread's compact card on Home's activity feed. Requests can be answered, active runs
// directed or stopped, and settled threads replied to without opening the thread; the
// header and full-form requests still route through `onOpen`.
import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, Keyboard, Pressable, StyleSheet, View } from "react-native";
import Animated, { Easing, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { canSteer, isSteerTurnEnded } from "../../../../../packages/koko-client/src/steering.ts";
import {
  clearStopPending,
  requestStopPending,
  stopPendingActive,
  STOP_PENDING_TIMEOUT_MS,
  type StopPending,
} from "../../../../../packages/koko-client/src/stopPending.ts";
import type { ApprovalDecision, Thread, UserMessage } from "../../state/protocol.ts";
import { codes, RpcCallError } from "../../state/protocol";
import {
  errorText,
  getState,
  listedThread,
  refresh,
  respondApproval,
  rpc,
  threadConnection,
  threadMachine,
  useAppValue,
  useThreadConnection,
  useThreadPreviewInputs,
} from "../../state/runtime";
import { pendingSends, sendWithPending } from "../../state/pendingSends";
import { restoredSortTime } from "../../state/restoredPlace";
import { rowPreview } from "../../state/rowPreview";
import type { ListsView } from "../../state/machineLists";
import { Alert } from "../../ui/Alert";
import { Busy } from "../../ui/Busy";
import { haptics } from "../../ui/haptics";
import {
  Button,
  ErrorBanner,
  Field,
  Icon,
  T,
  Tap,
  type IconName,
  type Tone,
} from "../../ui/primitives";
import { StatusGlyph } from "../../ui/TaskGlyphs";
import { radius, space, useTheme, useType, type Colors } from "../../ui/theme";
import { openPullPage } from "../openPull";
import {
  activitySummaryLine,
  asksUser,
  awaitingBody,
  canActOnThread,
  cleanSuggestions,
  isInteractivePending,
  isLongSuggestion,
  isRunningThread,
  isWorkingThread,
  joinEyebrow,
  pendingAnswerDecision,
  pendingButtonDecision,
  pendingSuggestions,
  pendingViewFor,
  relativeTimeOrEmpty,
  shortAgentName,
  viewAllowsCustom,
  viewAllowsEdit,
  type ActivityCardKind,
  type InteractivePendingView,
  type PendingDecisionKind,
  type PendingView,
} from "./activityCardModel.ts";

const NO_SUGGESTIONS: readonly string[] = [];

export type ActivityCardProps = {
  thread: Thread;
  sectionLabel?: string;
  project: string;
  machineName?: string;
  offline?: boolean;
  visible?: boolean;
  summary?: ListsView["activity"][number];
  /** Opens the thread; used by the card header and full-form requests. */
  onOpen: (thread: Thread) => void;
  /** Suggested replies/answers for this card. Never used for approvals. */
  suggestions?: readonly string[];
  /** Optional PR navigation; when omitted, the card uses the app's pull-request page. */
  onOpenPull?: (thread: Thread, prNumber: number) => void;
};

type ComposeMode = "list" | "review" | "edit" | "custom";

const isAlreadyResolved = (error: unknown) =>
  error instanceof RpcCallError && error.code === codes.ALREADY_RESOLVED;

function ActionPill({
  label,
  tone,
  onPress,
  busy = false,
  disabled = false,
}: {
  label: string;
  tone: "accent" | "negative" | "neutral" | "prominent";
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  const ink =
    tone === "accent"
      ? colors.accent
      : tone === "negative"
        ? colors.negative
        : tone === "prominent"
          ? colors.onProminent
          : colors.secondary;
  const background =
    tone === "accent"
      ? colors.accentSoft
      : tone === "negative"
        ? colors.negativeSoft
        : tone === "prominent"
          ? colors.prominent
          : colors.raised;
  const textTone: Tone =
    tone === "accent"
      ? "accent"
      : tone === "negative"
        ? "negative"
        : tone === "prominent"
          ? "onProminent"
          : "secondary";
  return (
    <Tap
      label={label}
      onPress={onPress}
      disabled={disabled || busy}
      feedback="scale"
      style={{
        flex: 1,
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingHorizontal: space.md,
        borderRadius: radius.full,
        backgroundColor: background,
      }}
    >
      {busy ? <Busy size="small" color={ink} accessibilityLabel={label} /> : null}
      <T variant="label" tone={textTone} style={{ flexShrink: 1, textAlign: "center" }}>
        {label}
      </T>
    </Tap>
  );
}

function MiniIconButton({
  name,
  label,
  onPress,
  disabled = false,
  color,
}: {
  name: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  color?: string;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      onPress={onPress}
      disabled={disabled}
      feedback="scale"
      hitSlop={6}
      style={{
        backgroundColor: colors.raised,
        width: 36,
        height: 36,
        minWidth: 36,
        minHeight: 36,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.full,
      }}
    >
      <Icon name={name} size={name === "xmark" ? 20 : 16} color={color ?? colors.ink} />
    </Tap>
  );
}

function CardTile({
  icon,
  color,
  background,
  working = false,
}: {
  icon?: IconName;
  color?: string;
  background: string;
  working?: boolean;
}) {
  return (
    <View
      style={{
        width: 32,
        height: 32,
        borderRadius: radius.md,
        borderCurve: "continuous",
        backgroundColor: background,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {working ? (
        <StatusGlyph phase="working" size={18} animated />
      ) : (
        <Icon name={icon!} size={18} color={color} />
      )}
    </View>
  );
}

const AnimatedCard = Animated.createAnimatedComponent(Pressable);
const HOLD_MS = 450;

function HoldReply({ text, disabled, onSend, onReview }: {
  text: string;
  disabled: boolean;
  onSend: () => void;
  onReview: () => void;
}) {
  const { colors } = useTheme();
  const progress = useSharedValue(0);
  const fill = useAnimatedStyle(() => ({ transform: [{ scaleX: progress.value }] }));
  const origin = useRef<{ pageX: number; pageY: number } | null>(null);
  useEffect(() => {
    if (disabled) {
      origin.current = null;
      progress.value = 0;
    }
  }, [disabled, progress]);
  function cancel() {
    origin.current = null;
    progress.value = 0;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={"Suggested reply: " + text}
      accessibilityHint="Hold to send, or activate to review first"
      accessibilityActions={[{ name: "activate", label: "Review reply" }]}
      onAccessibilityAction={({ nativeEvent }) => {
        if (!disabled && nativeEvent.actionName === "activate") onReview();
      }}
      disabled={disabled}
      delayLongPress={HOLD_MS}
      onPressIn={({ nativeEvent: { pageX, pageY } }) => {
        origin.current = { pageX, pageY };
        progress.value = 0;
        // This fill measures elapsed time. Only the long press can submit.
        progress.value = withTiming(1, { duration: HOLD_MS, easing: Easing.linear, reduceMotion: ReduceMotion.Never });
      }}
      onTouchMove={({ nativeEvent: { pageX, pageY } }) => {
        const start = origin.current;
        if (start && Math.hypot(pageX - start.pageX, pageY - start.pageY) > 10) cancel();
      }}
      onTouchCancel={cancel}
      onTouchEnd={cancel}
      onPressOut={cancel}
      onLongPress={() => {
        if (!origin.current || disabled || AppState.currentState !== "active") return;
        origin.current = null;
        progress.value = 1;
        onSend();
      }}
      style={{
        flexShrink: 1, minHeight: 40, paddingHorizontal: 12, paddingVertical: 6,
        alignItems: "center", justifyContent: "center", overflow: "hidden",
        borderRadius: radius.full, backgroundColor: colors.raised,
        borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line,
      }}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, {
        backgroundColor: colors.prominent, opacity: 0.26, transformOrigin: "left center",
      }, fill]} />
      <T variant="footnote" style={{ fontWeight: "500", textAlign: "center" }}>{text}</T>
    </Pressable>
  );
}

function SuggestionBlock({
  choices,
  onPickShort,
  onPickLong,
  onCustom,
  customLabel,
  showCustom,
  disabled,
  busy,
}: {
  choices: readonly string[];
  onPickShort: (text: string) => void;
  onPickLong: (index: number) => void;
  onCustom: () => void;
  customLabel: string;
  showCustom: boolean;
  disabled: boolean;
  busy: boolean;
}) {
  const { colors, dark } = useTheme();
  const navigation = useNavigation();
  const short: { text: string; index: number }[] = [];
  const long: { text: string; index: number }[] = [];
  choices.forEach((text, index) => (isLongSuggestion(text) ? long : short).push({ text, index }));
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
        <Icon name="sparkles" size={14} color={dark ? colors.prominent : colors.positive} />
        <T variant="caption" tone="secondary" style={{ flex: 1 }}>Suggested replies</T>
        {busy && <Busy size="small" color={colors.secondary} accessibilityLabel="Sending" />}
        {showCustom && !short.length && (
          <MiniIconButton name="pencil" label={customLabel} onPress={onCustom} disabled={disabled || busy} />
        )}
      </View>
      {short.length > 0 && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6 }}>
            {short.map(({ text, index }) => (
              <HoldReply
                key={text}
                text={text}
                disabled={disabled || busy}
                onSend={() => { if (navigation.isFocused()) onPickShort(text); }}
                onReview={() => onPickLong(index)}
              />
            ))}
          </View>
          {showCustom && (
            <MiniIconButton name="pencil" label={customLabel} onPress={onCustom} disabled={disabled || busy} color={colors.ink} />
          )}
        </View>
      )}
      {long.map(({ text, index }) => (
        <Tap
          key={`${index}:${text}`}
          label={`Review suggested reply: ${text}`}
          hint="Opens the full suggestion before sending"
          disabled={disabled || busy}
          onPress={() => onPickLong(index)}
          feedback="scale"
          style={{
            minHeight: 52,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            borderRadius: radius.md,
            borderCurve: "continuous",
            backgroundColor: colors.raised,
          }}
        >
          <T variant="callout" numberOfLines={2} style={{ flex: 1 }}>
            {text}
          </T>
          <Icon name="chevron.right" size={14} color={colors.accent} />
        </Tap>
      ))}
    </View>
  );
}

function ReviewBlock({
  index,
  total,
  text,
  canEdit,
  onClose,
  onEdit,
  onSend,
  busy,
  disabled,
}: {
  index: number;
  total: number;
  text: string;
  canEdit: boolean;
  onClose: () => void;
  onEdit: () => void;
  onSend: () => void;
  busy: boolean;
  disabled: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="sparkles" size={14} color={colors.secondary} />
        <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
          Suggested reply {index + 1} of {total}
        </T>
        <MiniIconButton name="xmark" label="Close suggested reply" onPress={onClose} disabled={busy} />
      </View>
      <View
        style={{
          backgroundColor: colors.raised,
          borderRadius: radius.md,
          borderCurve: "continuous",
          padding: space.md,
        }}
      >
        <T variant="callout" selectable>
          {text}
        </T>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {canEdit ? (
          <Button
            role="plain"
            size="medium"
            icon="pencil"
            label="Edit suggested reply"
            disabled={busy || disabled}
            onPress={onEdit}
          >
            Edit
          </Button>
        ) : null}
        <View style={{ flex: 1 }} />
        <Button
          role="prominent"
          size="medium"
          icon="arrow.up"
          label="Send suggested reply"
          busy={busy}
          disabled={disabled}
          onPress={onSend}
        >
          Send
        </Button>
      </View>
    </View>
  );
}

function ComposerBlock({
  value,
  onChangeText,
  placeholder,
  label,
  submitAccessibleLabel,
  onSubmit,
  onCancel,
  busy,
  disabled,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  label: string;
  submitAccessibleLabel: string;
  onSubmit: () => void;
  onCancel: () => void;
  busy: boolean;
  disabled: boolean;
}) {
  const { colors } = useTheme();
  const typography = useType();
  const canSend = !!value.trim();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View
        style={{
          flex: 1,
          minHeight: 40,
          flexDirection: "row",
          alignItems: "center",
          borderRadius: radius.full,
          borderWidth: 1,
          borderColor: colors.muted,
          backgroundColor: colors.raised,
          paddingRight: 3,
        }}
      >
        <View style={{ flex: 1 }}>
          <Field
            label={label}
            hideLabel
            value={value}
            onChangeText={onChangeText}
            multiline
            autoFocus={!disabled && !busy}
            editable={!busy && !disabled}
            placeholder={placeholder}
            style={{
              ...typography.subhead,
              minHeight: 38,
              maxHeight: 160,
              paddingHorizontal: 14,
              paddingVertical: 6,
              borderWidth: 0,
              borderRadius: radius.full,
              backgroundColor: "transparent",
              textAlignVertical: "center",
            }}
          />
        </View>
        <Tap
          label={submitAccessibleLabel}
          onPress={onSubmit}
          disabled={disabled || busy || !canSend}
          feedback="scale"
          hitSlop={5}
          style={{
            width: 34,
            height: 34,
            minWidth: 34,
            minHeight: 34,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.full,
            backgroundColor: colors.prominent,
          }}
        >
          {busy ? (
            <Busy size="small" color={colors.onProminent} accessibilityLabel={submitAccessibleLabel} />
          ) : (
            <Icon name="arrow.up" size={18} color={colors.onProminent} />
          )}
        </Tap>
      </View>
      <MiniIconButton name="xmark" label={`Close ${label.toLowerCase()}`} onPress={onCancel} disabled={busy} />
    </View>
  );
}

function tileFor(
  pending: PendingView | null,
  kind: ActivityCardKind,
  colors: Colors,
): { background: string; icon?: IconName; color?: string; working?: boolean } {
  if (pending) {
    if (pending.kind === "approval" || pending.kind === "open") {
      return { background: colors.warningSoft, icon: "shield", color: colors.warning };
    }
    return { background: colors.accentSoft, icon: "questionmark.circle", color: colors.accent };
  }
  if (kind === "working") return { background: colors.raised, working: true };
  if (kind === "failed") return { background: colors.negativeSoft, icon: "exclamationmark.triangle", color: colors.negative };
  if (kind === "waiting") return { background: colors.warningSoft, icon: "shield", color: colors.warning };
  return { background: colors.raised, icon: "checkmark.circle", color: colors.positive };
}

export function ActivityCard({ thread, visible, sectionLabel, project, machineName, offline, summary, onOpen, suggestions = NO_SUGGESTIONS, onOpenPull }: ActivityCardProps) {
  const { colors } = useTheme();
  const pending = useAppValue((state) =>
    state.approvals.find((approval) => approval.thread_id === thread.id),
  );
  const connection = useThreadConnection(thread.id);
  const previewInputs = useThreadPreviewInputs(thread.id);

  const pendingView = useMemo(() => (pending ? pendingViewFor(pending) : null), [pending]);
  const preview = useMemo(
    () =>
      rowPreview({
        daemonPreview: thread.latest_reply_preview,
        fallbackReply: previewInputs.reply,
        prNumbers: previewInputs.prNumbers,
      }),
    [thread.latest_reply_preview, previewInputs],
  );

  const online = connection.open && !offline;
  const eligible = canActOnThread(thread, true);
  const canAct = eligible && online;
  const running = isRunningThread(thread);
  const working = isWorkingThread(thread, summary);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const questions = !pending && online && (previewInputs.lastSeq ?? -1) >= thread.last_seq
    ? previewInputs.pendingQuestions : undefined;
  const waiting =
    !pending &&
    (!!questions?.length || thread.status === "awaiting-approval" || !!summary?.pending_request || !!summary?.pending_child_request);
  const kind: ActivityCardKind = pending
    ? "pending"
    : waiting
      ? "waiting"
      : working
        ? "working"
        : thread.status === "failed"
          ? "failed"
          : "settled";

  const interactivePending: InteractivePendingView | null =
    pendingView && isInteractivePending(pendingView) ? pendingView : null;
  const pendingInteractive = interactivePending !== null;
  const replyCard = !pending && !waiting && (kind === "working" || kind === "settled" || kind === "failed");

  const [mode, setMode] = useState<ComposeMode>("list");
  const generated = useGeneratedReplies(
    !!visible && canAct && !pending && !waiting && !working && !running && mode === "list",
    connection.machineId, thread.id, thread.latest_reply_preview, suggestions,
  );
  const choices = pendingInteractive
    ? pendingSuggestions(interactivePending, suggestions)
    : replyCard && eligible
      ? cleanSuggestions(generated)
      : [];
  const canCustom = pendingInteractive ? viewAllowsCustom(interactivePending) : true;
  const canEditChoice = pendingInteractive ? viewAllowsEdit(interactivePending) : true;
  const interactionEnabled = pendingInteractive ? online : canAct;

  const [reviewChoice, setReviewChoice] = useState<{ text: string; index: number; total: number; seq: number } | null>(null);
  const [draft, setDraft] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [stopPending, setStopPending] = useState<StopPending | null>(null);
  const queuedAction = busyAction !== null;

  const mounted = useRef(true);
  const lock = useRef<symbol | null>(null);
  const stopRef = useRef<StopPending | null>(null);
  const composerSeqRef = useRef<number | null>(null);
  const viewKey = `${thread.id}\u0000${pending?.id ?? ""}`;
  const viewKeyRef = useRef(viewKey);
  viewKeyRef.current = viewKey;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    lock.current = null;
    stopRef.current = null;
    composerSeqRef.current = null;
    setBusyAction(null);
    setStopPending(null);
    setError("");
    setMode("list");
    setReviewChoice(null);
    setDraft("");
  }, [thread.id, pending?.id]);

  // A review is tied to the exact suggestion and thread version the reader opened.
  // New activity closes it instead of leaving a stale suggestion one tap from sending.
  useEffect(() => {
    if (!reviewChoice || thread.last_seq === reviewChoice.seq || busyAction !== null) return;
    setReviewChoice(null);
    setMode("list");
    setDraft("");
    setError("This thread changed. Review the suggestion again.");
  }, [thread.last_seq, reviewChoice, busyAction]);

  const stopping = stopPendingActive(stopPending, thread.id, running, Date.now());
  useEffect(() => {
    if (!stopPending) return;
    if (!online || !running || stopPending.threadId !== thread.id) {
      stopRef.current = null;
      setStopPending(null);
      return;
    }
    const timer = setTimeout(() => {
      stopRef.current = null;
      setStopPending(null);
    }, Math.max(0, stopPending.requestedAt + STOP_PENDING_TIMEOUT_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [stopPending, online, running, thread.id]);

  const selectedSuggestion = reviewChoice?.text;
  const reviewing = (mode === "review" || mode === "edit") && reviewChoice !== null;
  const editing = mode === "edit" && reviewChoice !== null;
  const needsAnswerButton =
    pendingInteractive && interactivePending.kind !== "ui-select" && choices.length === 0;
  const showComposer = mode === "custom" || editing;
  const showSuggestions = choices.length > 0 && !reviewing && !showComposer;

  function beginAction(action: string): symbol | null {
    if (lock.current) return null;
    const token = Symbol(action);
    lock.current = token;
    setBusyAction(action);
    setError("");
    return token;
  }

  function endAction(token: symbol) {
    if (lock.current !== token) return;
    lock.current = null;
    if (mounted.current) setBusyAction(null);
  }

  function resetComposer() {
    setMode("list");
    setReviewChoice(null);
    setDraft("");
    composerSeqRef.current = null;
  }

  async function respond(decision: ApprovalDecision, busyKey: string) {
    if (!pending) return;
    const key = viewKey;
    if (!getState().approvals.some((approval) => approval.id === pending.id)) {
      setError("This request was already handled.");
      void refresh(threadMachine(thread.id)).catch(() => {});
      return;
    }
    const token = beginAction(busyKey);
    if (!token) return;
    try {
      await respondApproval(pending, decision);
      haptics.success();
      Keyboard.dismiss();
    } catch (e) {
      if (viewKeyRef.current !== key) return;
      if (isAlreadyResolved(e)) {
        setError("This request was already handled.");
        void refresh(threadMachine(thread.id)).catch(() => {});
      } else {
        setError(errorText(e, "respond to the request"));
      }
      haptics.error();
    } finally {
      endAction(token);
    }
  }

  function submitButton(kind: PendingDecisionKind) {
    if (!pendingView) return;
    const decision = pendingButtonDecision(pendingView, kind);
    if (!decision) return;
    const busyKey = kind === "approve-once" ? "approve" : kind;
    void respond(decision, busyKey);
  }

  async function submitAnswer(text: string) {
    if (!pending || !interactivePending) return;
    const decision = pendingAnswerDecision(pending, interactivePending, text);
    if (!decision) {
      setError("Choose one of the options or write a valid answer.");
      return;
    }
    const key = viewKey;
    if (!getState().approvals.some((approval) => approval.id === pending.id)) {
      setError("This request was already handled.");
      void refresh(threadMachine(thread.id)).catch(() => {});
      return;
    }
    const token = beginAction("answer");
    if (!token) return;
    try {
      await respondApproval(pending, decision);
      haptics.success();
      Keyboard.dismiss();
      if (mounted.current && viewKeyRef.current === key) resetComposer();
    } catch (e) {
      if (viewKeyRef.current !== key) return;
      if (isAlreadyResolved(e)) {
        setError("This request was already handled.");
        void refresh(threadMachine(thread.id)).catch(() => {});
      } else {
        setError(errorText(e, "send your answer"));
      }
      haptics.error();
    } finally {
      endAction(token);
    }
  }

  async function sendReply(text: string, baseSeq: number) {
    const value = text.trim();
    if (!value) return;
    const key = viewKey;
    const latest = listedThread(thread.id) ?? thread;
    if (!canActOnThread(latest, threadConnection(thread.id).open)) {
      setError("This thread can no longer take a reply.");
      return;
    }
    if (latest.last_seq !== baseSeq) {
      if (mode === "custom" && !reviewChoice) {
        composerSeqRef.current = latest.last_seq;
        setError("This thread changed. Send again to confirm your reply.");
      } else {
        resetComposer();
        setError("This thread changed. Review the suggestion again.");
      }
      void refresh(threadMachine(thread.id)).catch(() => {});
      return;
    }
    const token = beginAction("reply");
    if (!token) return;
    const message: UserMessage = { parts: [{ type: "text", text: value }] };
    const machineId = threadMachine(thread.id);
    try {
      if (isRunningThread(latest)) {
        const id = randomUUID();
        if (canSteer(latest.provider)) {
          try {
            await rpc("threads.steer", { thread_id: thread.id, id, message }, machineId);
          } catch (e) {
            if (!isSteerTurnEnded(e)) throw e;
            await rpc("queue.add", { thread_id: thread.id, id, message }, machineId);
            await refresh(machineId);
          }
        } else {
          await rpc("queue.add", { thread_id: thread.id, id, message }, machineId);
          await refresh(machineId);
        }
      } else {
        const before = new Set(pendingSends.pendingFor(thread.id).map((send) => send.id));
        const receipt = await sendWithPending(thread.id, message);
        if (!receipt) {
          const added = pendingSends.pendingFor(thread.id).find((send) => !before.has(send.id));
          if (added?.state === "failed") throw new Error(added.error || "Your reply could not be sent.");
        }
      }
      if (mode === "custom" || (mode === "edit" && value !== reviewChoice?.text)) {
        recordReplyStyleText(value);
      }
      haptics.success();
      Keyboard.dismiss();
      if (mounted.current && viewKeyRef.current === key) resetComposer();
    } catch (e) {
      if (viewKeyRef.current !== key) return;
      setError(errorText(e, "send your reply"));
      haptics.error();
    } finally {
      endAction(token);
    }
  }

  async function stopAgent() {
    const latest = listedThread(thread.id) ?? thread;
    if (!canActOnThread(latest, threadConnection(thread.id).open) || !isRunningThread(latest)) return;
    const next = requestStopPending(stopRef.current, thread.id, true, Date.now());
    if (!next.send) return;
    stopRef.current = next.pending;
    setStopPending(next.pending);
    setError("");
    try {
      // The row this Stop was tapped on: a clear from another device after it makes the stop stale (#869).
      await rpc("threads.interrupt", { thread_id: thread.id, seen_through: latest.last_seq }, threadMachine(thread.id));
      haptics.commit();
    } catch (e) {
      if (stopRef.current?.threadId === thread.id) {
        stopRef.current = null;
        if (mounted.current) setStopPending(null);
      }
      if (mounted.current) setError(errorText(e, "stop the agent"));
      haptics.error();
    }
  }

  function confirmStop() {
    if (!canAct || !running || stopping) return;
    Alert.alert(
      "Stop the agent?",
      "The current run will stop. You can send another message afterward.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Stop agent", style: "destructive", onPress: () => void stopAgent() },
      ],
    );
  }

  function pickShort(text: string) {
    if (!interactionEnabled || busyAction) return;
    if (pendingInteractive && interactivePending) void submitAnswer(text);
    else if (replyCard) void sendReply(text, thread.last_seq);
  }

  function pickLong(index: number) {
    const choice = choices[index];
    if (!choice || !interactionEnabled || busyAction) return;
    setError("");
    setReviewChoice({
      text: choice,
      index,
      total: choices.length,
      seq: thread.last_seq,
    });
    setDraft(choice);
    setMode("review");
  }

  function openCustom() {
    if (!interactionEnabled || busyAction) return;
    setError("");
    setReviewChoice(null);
    setDraft("");
    composerSeqRef.current = thread.last_seq;
    setMode("custom");
  }

  function openEdit() {
    if (!reviewChoice || !canEditChoice || busyAction) return;
    setError("");
    setDraft(reviewChoice.text);
    setMode("edit");
  }

  function closeComposer() {
    if (busyAction) return;
    setError("");
    resetComposer();
  }

  function submitReview() {
    if (!reviewChoice) return;
    if (pendingInteractive && interactivePending) void submitAnswer(reviewChoice.text);
    else if (replyCard) void sendReply(reviewChoice.text, reviewChoice.seq);
  }

  function submitComposer() {
    const text = draft.trim();
    if (!text) return;
    if (pendingInteractive && interactivePending) void submitAnswer(text);
    else if (replyCard) {
      const seq = editing && reviewChoice ? reviewChoice.seq : (composerSeqRef.current ?? thread.last_seq);
      void sendReply(text, seq);
    }
  }

  function openPr() {
    const number = previewInputs.prNumbers[0];
    if (number === undefined) return;
    if (onOpenPull) onOpenPull(thread, number);
    else openPullPage({ projectId: thread.project_id, number, threadId: thread.id });
  }

  const agent = shortAgentName(thread.provider.kind);
  const machine =
    machineName ?? (connection.name && connection.name !== "your computer" ? connection.name : "");
  const pendingFromUser = !!pending && asksUser(pending);
  const time = relativeTimeOrEmpty(pending ? pending.created_at : restoredSortTime(thread));
  let eyebrow: string;
  if (pendingView) {
    eyebrow = joinEyebrow([
      project,
      pendingFromUser ? agent || machine || "Question" : machine || "Request",
      time,
    ]);
  } else if (kind === "working") {
    eyebrow = joinEyebrow([project, agent || machine, "Working"]);
  } else if (kind === "failed") {
    eyebrow = joinEyebrow([project, "Failed", time]);
  } else if (kind === "waiting") {
    eyebrow = joinEyebrow([project, machine || "Needs you", time]);
  } else {
    eyebrow = joinEyebrow([project, thread.status === "archived" ? "Archived" : sectionLabel ?? "Settled", time]);
  }
  const eyebrowTone: Tone = pendingView
    ? pendingFromUser
      ? "accent"
      : "warning"
    : kind === "working"
      ? "positive"
      : kind === "failed"
        ? "negative"
        : "secondary";

  const title = thread.title?.trim() || "Untitled thread";
  const body =
    pendingView
      ? pendingView.body
      : waiting
        ? awaitingBody(summary)
        : working
          ? preview.text ?? "Working…"
          : thread.status === "failed"
            ? preview.text ?? "The last turn failed."
            : preview.text ?? (thread.status === "archived" ? "Thread archived." : "");
  const workingSummary = activitySummaryLine(summary);
  const tile = tileFor(pendingView, kind, colors);
  const statusWord =
    pendingView
      ? pendingFromUser
        ? "Needs an answer"
        : "Needs approval"
      : kind === "working"
        ? "Working"
        : kind === "failed"
          ? "Failed"
          : kind === "waiting"
            ? "Needs you"
            : thread.status === "archived"
              ? "Archived"
              : "Settled";
  const prNumber = previewInputs.prNumbers[0];
  const showPr = prNumber !== undefined && (kind === "settled" || kind === "failed");
  const directionLabel =
    kind === "working" && running
      ? canSteer(thread.provider)
        ? "Send direction"
        : "Queue follow-up"
      : "Reply";
  const composerDisabled = !interactionEnabled || queuedAction;
  const actionDisabled = !online || queuedAction;
  const stopDisabled = !canAct || stopping || queuedAction;

  const scale = useSharedValue(1);
  const cardStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const pressIn = () => { scale.value = withTiming(0.982, { duration: 80 }); };
  const pressOut = () => { scale.value = withTiming(1, { duration: 145 }); };

  return (
    <AnimatedCard
      accessible={false}
      onPressIn={pressIn}
      onPressOut={pressOut}
      onPress={() => onOpen(thread)}
      style={[cardStyle, {
        padding: 14,
        borderRadius: radius.lg,
        borderCurve: "continuous",
        backgroundColor: colors.card,
        borderWidth: 1,
        borderColor: colors.line,
        gap: space.sm,
      }]}
    >
      <Tap
        onPressIn={pressIn}
        onPressOut={pressOut}
        label={`${title}. ${eyebrow}. ${statusWord}`}
        hint="Opens the thread"
        feedback="none"
        onPress={() => onOpen(thread)}
        style={{ flexDirection: "row", alignItems: "center", gap: space.md, borderRadius: radius.md }}
      >
        <CardTile icon={tile.icon} color={tile.color} background={tile.background} working={tile.working} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
            {project ? <ProjectMark threadId={thread.id} projectId={thread.project_id} /> : null}
            <T variant="caption" tone={eyebrowTone} numberOfLines={1} style={{ fontWeight: "500", flexShrink: 1 }}>
              {eyebrow}
            </T>
          </View>
          <T variant="callout" style={{ fontWeight: "600" }} numberOfLines={2}>
            {title}
          </T>
        </View>
        <Icon name="chevron.right" size={14} color={colors.muted} />
      </Tap>

      {body ? (
        <T variant="subhead" numberOfLines={kind === "working" ? 2 : 3}>
          {body}
        </T>
      ) : null}

      {pendingView && (pendingView.kind === "approval" || pendingView.kind === "open") && pendingView.detail ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: space.sm,
            backgroundColor: colors.raised,
            borderRadius: radius.md,
            borderCurve: "continuous",
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
          }}
        >
          <View style={{ paddingTop: 2 }}>
            <Icon
              name={pendingView.command ? "terminal" : "doc"}
              size={15}
              color={colors.secondary}
            />
          </View>
          <T variant="code" selectable style={{ flex: 1, flexShrink: 1 }}>
            {pendingView.detail}
          </T>
        </View>
      ) : null}

      {pendingView?.kind === "approval" ? (
        <>
          {!online ? (
            <T variant="footnote" tone="secondary">
              Reconnect to respond.
            </T>
          ) : null}
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <ActionPill
              label="Reject"
              tone="negative"
              busy={busyAction === "reject"}
              disabled={actionDisabled}
              onPress={() => submitButton("reject")}
            />
            <ActionPill
              label="Approve once"
              tone="accent"
              busy={busyAction === "approve"}
              disabled={actionDisabled}
              onPress={() => submitButton("approve-once")}
            />
          </View>
        </>
      ) : null}

      {pendingView?.kind === "ui-confirm" ? (
        <>
          {!online ? (
            <T variant="footnote" tone="secondary">
              Reconnect to respond.
            </T>
          ) : null}
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <ActionPill
              label="Decline"
              tone="negative"
              busy={busyAction === "decline"}
              disabled={actionDisabled}
              onPress={() => submitButton("decline")}
            />
            <ActionPill
              label="Confirm"
              tone="accent"
              busy={busyAction === "confirm"}
              disabled={actionDisabled}
              onPress={() => submitButton("confirm")}
            />
          </View>
        </>
      ) : null}

      {pending && pendingView?.kind === "open" ? (
        secretRequestInput(pending) || !online ? (
          <Button role="tinted" size="medium" label={pendingView.label} onPress={() => onOpen(thread)}>
            {pendingView.label}
          </Button>
        ) : expandedId === pending.id ? (
          <ApprovalPanel key={pending.id} approval={pending} />
        ) : (
          <Button role="tinted" size="medium" onPress={() => setExpandedId(pending.id)}>
            Review request
          </Button>
        )
      ) : null}
      {questions?.map(request => (
        <AsyncQuestions key={request.id} request={request} threadId={thread.id} />
      ))}
      {waiting && !questions?.length && (
        <Button role="tinted" size="medium" onPress={() => onOpen(thread)}>Open request</Button>
      )}

      {pendingInteractive ? (
        <>
          {!online ? (
            <T variant="footnote" tone="secondary">
              Reconnect to respond.
            </T>
          ) : null}
          {needsAnswerButton && mode === "list" && (
            <Button role="tinted" size="medium" disabled={composerDisabled} onPress={openCustom}>
              Answer
            </Button>
          )}
          {showSuggestions ? (
            <SuggestionBlock
              key={viewKey + ":" + thread.last_seq}
              choices={choices}
              onPickShort={pickShort}
              onPickLong={pickLong}
              onCustom={openCustom}
              customLabel={pendingInteractive && interactivePending.kind === "question" ? "Write a custom answer" : "Write a custom reply"}
              showCustom={canCustom}
              disabled={composerDisabled}
              busy={busyAction === "answer"}
            />
          ) : null}
          {reviewing && !editing && selectedSuggestion !== undefined ? (
            <ReviewBlock
              index={reviewChoice?.index ?? 0}
              total={reviewChoice?.total ?? choices.length}
              text={selectedSuggestion}
              canEdit={canEditChoice}
              onClose={closeComposer}
              onEdit={openEdit}
              onSend={submitReview}
              busy={busyAction === "answer"}
              disabled={composerDisabled}
            />
          ) : null}
          {showComposer ? (
            <ComposerBlock
              value={draft}
              onChangeText={setDraft}
              placeholder={
                pendingInteractive && interactivePending.kind === "question" && interactivePending.question.options.length
                  ? "Write a different answer"
                  : "Write your answer…"
              }
              label="Your answer"
              submitAccessibleLabel="Send answer"
              onSubmit={submitComposer}
              onCancel={closeComposer}
              busy={busyAction === "answer"}
              disabled={composerDisabled}
            />
          ) : null}
        </>
      ) : null}

      {replyCard ? (
        <>
          {!online && (kind === "working" || kind === "settled" || kind === "failed") ? (
            <Tap label="Reconnect to reply" onPress={() => router.push("/machines")}
              style={{ alignSelf: "flex-end", minHeight: 44, justifyContent: "center" }}>
              <T variant="footnote" tone="accent">Reconnect to reply</T>
            </Tap>
          ) : null}
          {showSuggestions ? (
            <SuggestionBlock
              key={viewKey + ":" + thread.last_seq}
              choices={choices}
              onPickShort={pickShort}
              onPickLong={pickLong}
              onCustom={openCustom}
              customLabel="Write a custom reply"
              showCustom
              disabled={composerDisabled}
              busy={busyAction === "reply"}
            />
          ) : null}
          {reviewing && !editing && selectedSuggestion !== undefined ? (
            <ReviewBlock
              index={reviewChoice?.index ?? 0}
              total={reviewChoice?.total ?? choices.length}
              text={selectedSuggestion}
              canEdit
              onClose={closeComposer}
              onEdit={openEdit}
              onSend={submitReview}
              busy={busyAction === "reply"}
              disabled={composerDisabled}
            />
          ) : null}
          {showComposer ? (
            <ComposerBlock
              value={draft}
              onChangeText={setDraft}
              placeholder="Write a reply…"
              label="Your reply"
              submitAccessibleLabel="Send reply"
              onSubmit={submitComposer}
              onCancel={closeComposer}
              busy={busyAction === "reply"}
              disabled={composerDisabled}
            />
          ) : null}
          {!reviewing && !showComposer && (kind === "working" || !showSuggestions || showPr) ? (
            kind === "working" ? (
              <View style={{ gap: space.sm }}>
                {!!workingSummary && (
                  <T variant="footnote" tone="secondary" numberOfLines={2}>
                    {workingSummary}
                  </T>
                )}
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  {eligible && running ? (
                    <ActionPill
                      label={stopping ? "Stopping…" : "Stop"}
                      tone="negative"
                      disabled={stopDisabled}
                      onPress={confirmStop}
                    />
                  ) : null}
                  {eligible ? (
                    <ActionPill
                      label={directionLabel}
                      tone="accent"
                      disabled={!canAct || queuedAction || stopping}
                      onPress={openCustom}
                    />
                  ) : null}
                </View>
              </View>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                {showPr ? (
                  <Tap
                    label="View pull request"
                    hint="Opens the linked pull request"
                    onPress={openPr}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: space.xs,
                      borderRadius: radius.full,
                    }}
                  >
                    <Icon name="arrow.triangle.pull" size={15} color={colors.secondary} />
                    <T variant="label" tone="secondary">
                      View PR
                    </T>
                  </Tap>
                ) : null}
                <View style={{ flex: 1 }} />
                {eligible && !showSuggestions ? (
                  <Tap
                    label="Reply"
                    hint="Writes a reply on this card"
                    disabled={!canAct || queuedAction}
                    onPress={openCustom}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: space.xs,
                      borderRadius: radius.full,
                    }}
                  >
                    <Icon name="arrow.turn.up.left" size={15} color={colors.accent} />
                    <T variant="label" tone="accent">
                      Reply
                    </T>
                  </Tap>
                ) : null}
              </View>
            )
          ) : null}
        </>
      ) : null}

      {error ? <ErrorBanner error={error} /> : null}
    </AnimatedCard>
  );
}

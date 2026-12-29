import * as Clipboard from "expo-clipboard";
import { useViewability } from "@legendapp/list/react-native";
import { router } from "expo-router";
import { memo, useCallback, useContext, useMemo, useRef, useState } from "react";
import { Linking, Platform, Share, StyleSheet, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { GROUP_COPY, outsideChangeText, outsideEditsText } from "../../../../packages/koko-client/src/groups";
import { pageRowDone } from "../../../../packages/koko-client/src/browserOpen";
import { forkNotice, forkNoticeText } from "../../../../packages/koko-client/src/forkMachine";
import { accountNotice } from "../../../../packages/koko-client/src/accountNotices";
import { isRetryNotice, retryNoticeText, retryRemainingMs } from "../../../../packages/koko-client/src/retryNotice";
import { harnessSwitchDetails, harnessSwitchNotice } from "../../../../packages/koko-client/src/harnessSwitch";
import { ACCOUNT_WAIT_CONTINUE_FEATURE } from "../../../../packages/koko-client/src/types";
import { hookWarningDetails, hookWarningHelp } from "../../../../packages/koko-client/src/hookWarnings";
import { Details } from "../ui/Problem";
import { useShareMessageAsImage } from "./shareImage";
import { coordinatorCardLine } from "../../../../packages/koko-client/src/coordinatorCards";
import { secretRequestInput } from "../../../../packages/koko-client/src/secretRequest";
import { agentResultItems, threadMessagePart } from "../../../../packages/koko-client/src/delegations";
import { scheduleCaptionLabel, scheduleRow } from "../../../../packages/koko-client/src/scheduledPrompt";
import {
  chosenAnswers,
  expiredQuestion,
  replyInChatMessage,
  requestRecord,
} from "../../../../packages/koko-client/src/requestCards";
import { pickRecordText, pickRequestInput } from "../../../../packages/koko-client/src/pickRequest";
import { approvalEndLabel } from "../../../../packages/koko-client/src/approvalOutcome";
import { answerRowText, visualAnswerInput } from "../../../../packages/koko-client/src/visualAnswer";
import { questionsFor } from "../../../../packages/koko-client/src/userInput";
import { toolLine } from "../../../../packages/koko-client/src/toolActivity";
import { displayCommand } from "../../../../packages/koko-client/src/displayCommand";
import { commandOf } from "../../../../packages/koko-client/src/signIn";
import type { LoginRecipe } from "../../../../packages/koko-client/src/loginRecipes";
import { sendFollowUp } from "../state/followUp";
import { clearQuestionDraftIfUnchanged, questionDraft } from "../state/questionDrafts";
import { createNote } from "../state/notes";
import { savedMessageMarkdown } from "../state/notesModel";
import { newChatFromMessage, openQuotePart, quoteMessage } from "../state/quote";
import { isMessagePinned, setMessagePin } from "../state/pins";
import { type ApprovalDecision, type ApprovalRequest } from "../state/protocol";
import { errorText, getState, problemFor, rpc, threadSupports, useThreadValue } from "../state/runtime";
import { agentImageSource, agentImageThumbnailSource } from "../state/machineRequests";
import { type Block, type ThreadState } from "../state/transcript";
import type { TurnRow } from "../state/turnRows";
import { MemoryReceiptsRow } from "./Pals";
import { PalConsultationRow } from "./PalConsultationRow";
import { turnFooterText } from "../state/format";
import { regenerableTurnId, workDuration } from "../state/turnRows";
import { ContextMenu, type MenuItem } from "../ui/ActionMenu";
import { Markdown } from "../ui/Markdown";
import { FindText, useFindQuery } from "../ui/FindHighlight";
import { Button, ErrorBanner, Icon, T, Tap, styles } from "../ui/primitives";
import { failedToast } from "../ui/failedToast";
import { showToast } from "../ui/Toast";
import { useStreamedText } from "../ui/useStreamedText";
import { useForegroundNow } from "../ui/useForegroundNow";
import { radius, space, useTheme } from "../ui/theme";
import { ApprovalPanel } from "./Approvals";
import { HoistedQuestionsContext } from "./QuestionSheet";
import { CoordinatorCardLine, IdleCompactionRow, RotationRow, SystemRowLine } from "./CoordinatorCards";
import { AgentUpdatedRow, ContextChangedRow, ForkedRow, RewindRow, SessionClearedRow, SettingsChangedRow } from "./SessionMarkers";
import { EditedFilesCard, confirmRewind, regenerateReply } from "./EditedFiles";
import { Lightbox } from "./Lightbox";
import { HistoryRow } from "./HistoryRow";
import { LongPressArea } from "./LongPressArea";
import { copyStreamingReply } from "./streamingCopy";
import { PrLinkCard } from "./PrLinkCard";
import { TurnProblemLine } from "./TurnProblem";
import { trailingLimitErrorId } from "../state/errorCardModel";
import { useLimitPanelActive } from "../state/limitPanel";
import { MessagePart } from "./MessagePart";
import { RequestRecordLine, SettledLine } from "./RequestCards";
import { SecretRequestLine } from "./SecretRequest";
import { UserMessageBubble } from "./UserMessageBubble";
import { InlineVisual } from "./Visual";
import { AgentsGroupRow, ProcessesRow, TaskWorkRow, ToolWorkRow, WorkSummaryRow, orchestrationRowFor } from "./WorkRow";
import { AuthedImage } from "../ui/AuthedImage";

/** "Waiting for Work until 15:00": continue now on the same account (where the thread's computer takes it), or stop waiting. */
function AccountWaitRow({ threadId, text }: { threadId: string; text: string }) {
  const [busy, setBusy] = useState(false);
  // The limit panel above the composer is the one card for this wait.
  const panelActive = useLimitPanelActive(threadId);
  if (panelActive) return null;
  const run = (method: "threads.account_wait.continue" | "threads.interrupt", action: string) => {
    if (busy) return;
    setBusy(true);
    rpc(method, method === "threads.interrupt" ? { thread_id: threadId, seen_through: getState().threads.find((thread) => thread.id === threadId)?.last_seq } : { thread_id: threadId })
      .catch((e) => failedToast(e, action, { params: { thread_id: threadId } }))
      .finally(() => setBusy(false));
  };
  const canContinue = threadSupports(threadId, ACCOUNT_WAIT_CONTINUE_FEATURE);
  return (
    <View style={{ gap: space.xs }}>
      <T variant="footnote" tone="secondary">{text}</T>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg }}>
        {canContinue ? (
          <Tap label="Continue now on the same account" disabled={busy} onPress={() => run("threads.account_wait.continue", "continue now")} style={{ minHeight: 36, justifyContent: "center" }}>
            <T variant="footnote" tone="accent" style={{ fontWeight: "500" }}>Continue now</T>
          </Tap>
        ) : null}
        <Tap label="Cancel the wait" disabled={busy} onPress={() => run("threads.interrupt", "cancel the wait")} style={{ minHeight: 36, justifyContent: "center" }}>
          <T variant="footnote" tone="accent">Cancel</T>
        </Tap>
      </View>
    </View>
  );
}

/** Quiet warning after a group worktree turn: a left-out repository's own checkout changed. Never reverted. */
function OutsideChangeRow({ block, threadId }: { block: Extract<Block, { kind: "outside_repo_changed" }>; threadId: string }) {
  const { colors } = useTheme();
  const text = outsideChangeText(block.repos.map((repo) => repo.name));
  const open = () => {
    const projectId = getState().threads.find((thread) => thread.id === threadId)?.project_id;
    if (projectId) router.push({ pathname: "/workspace", params: { projectId, tab: "Files", reveal: block.repos[0]?.repo } });
  };
  return (
    <View style={[styles.line, { gap: space.sm }]} accessibilityRole="alert">
      <Icon name="exclamationmark.triangle" size={14} color={colors.warning} />
      <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
        {text}
      </T>
      <Tap label={`${GROUP_COPY.outsideChangeOpen} ${block.repos.map((repo) => repo.name).join(", ")}`} onPress={open}>
        <T variant="footnote" tone="accent" style={{ fontWeight: "500" }}>
          {GROUP_COPY.outsideChangeOpen}
        </T>
      </Tap>
    </View>
  );
}

/** Quiet row after a turn whose tool records show edits outside the thread's folder, which its diff cannot show. */
function OutsideEditsRow({ block }: { block: Extract<Block, { kind: "outside_edits_detected" }> }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.line, { gap: space.sm }]} accessibilityRole="alert">
      <Icon name="exclamationmark.triangle" size={14} color={colors.warning} />
      <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
        {outsideEditsText(block.edits)}
      </T>
    </View>
  );
}

/** A page a command in the agent's session tried to open: a link that opens in this device's browser, or Dismiss. */
function PageRow({ block, threadId }: { block: Extract<Block, { kind: "browser_open" }>; threadId: string }) {
  const { colors } = useTheme();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { request, resolution } = block;
  const here = Platform.OS === "ios" ? (Platform.isPad ? "iPad" : "iPhone") : "this phone";
  const resolve = async (outcome: "opened" | "dismissed") => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (outcome === "opened") await Linking.openURL(request.url);
      await rpc("threads.browser.resolve", { thread_id: threadId, request_id: request.id, outcome, ...(outcome === "opened" ? { opened_on: here } : {}) });
    } catch (e) {
      setError(errorText(e, outcome === "opened" ? "open the page" : "dismiss the page"));
    } finally {
      setBusy(false);
    }
  };
  if (resolution) return <SettledLine icon={"globe"} text={pageRowDone(request, resolution).replaceAll("`", "")} />;
  return (
    <View style={{ gap: space.xs }}>
      <View style={[styles.line, { gap: space.sm }]}>
        <Icon name="globe" size={14} color={colors.muted} />
        <Tap label={`Open ${request.host}`} onPress={() => void resolve("opened")} style={{ flex: 1, minHeight: 36, justifyContent: "center" }}>
          <T variant="footnote" tone="secondary">
            {`${request.machine_name || "A command"} wants to open `}
            <T variant="footnote" tone="accent" style={{ fontWeight: "500" }}>{request.host}</T>
          </T>
        </Tap>
        <Tap label={`Dismiss ${request.host}`} onPress={() => void resolve("dismissed")} style={{ minHeight: 36, justifyContent: "center" }}>
          <T variant="footnote" tone="secondary">Dismiss</T>
        </Tap>
      </View>
      {error ? <T variant="footnote" tone="negative">{error}</T> : null}
    </View>
  );
}

/** Koko's own row ("Setup started") above the user's words, which keep their bubble. */
function SystemRowMessage({ block, threadId }: { block: Extract<Block, { kind: "user" }>; threadId: string }) {
  const rows = block.message.parts.flatMap((part) => (part.type === "system_row" ? [part] : []));
  const own = useMemo(() => ({ ...block, message: { ...block.message, parts: block.message.parts.filter((part) => part.type !== "system_row") } }), [block]);
  const schedule = scheduleRow(block.message.parts);
  if (schedule) return <ScheduleCaption block={own} threadId={threadId} row={schedule} />;
  return (
    <View>
      {rows.map((row, index) => <SystemRowLine key={index} text={row.text} />)}
      {own.message.parts.length > 0 && <UserMessageBubble block={own} threadId={threadId} />}
    </View>
  );
}

/**
 * A scheduled run's prompt (#393): one quiet, left-aligned caption naming the
 * schedule, folded by default. Expanding shows the usual bubble in place, so
 * long-press Copy, Quote, Share and Edit from here act on the full prompt.
 * There is no schedules page on mobile, so no schedule link is offered.
 */
function ScheduleCaption({ block, threadId, row }: { block: Extract<Block, { kind: "user" }>; threadId: string; row: NonNullable<ReturnType<typeof scheduleRow>> }) {
  const { colors } = useTheme();
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor === block.id;
  return (
    <View style={{ gap: space.sm }}>
      <Tap
        label={scheduleCaptionLabel(row, expanded)}
        hint={expanded ? "Hides the prompt" : "Shows the prompt"}
        expanded={expanded}
        onPress={() => setExpandedFor(expanded ? null : block.id)}
        hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
        style={{ alignSelf: "flex-start", maxWidth: "100%" }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="clock" size={13} color={colors.muted} />
          <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>{row.text}</T>
          <T variant="footnote" tone="muted">{expanded ? "Hide" : "Prompt"}</T>
          <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={colors.muted} />
        </View>
      </Tap>
      {expanded && block.message.parts.length > 0 && <UserMessageBubble block={block} threadId={threadId} />}
    </View>
  );
}

const threadLive = (threadId: string) =>
  ["running", "awaiting-approval"].includes(getState().threads.find((thread) => thread.id === threadId)?.status ?? "");

/** A retry notice counting down once a second while its turn runs; settled words after. */
function RetryNoticeLine({ block, threadId }: { block: Extract<Block, { kind: "notice" }>; threadId: string }) {
  const live = threadLive(threadId);
  // The period follows the last render's remaining time: ticking starts while
  // time is left and stops on the render after it runs out.
  const [ticking, setTicking] = useState(
    () => (retryRemainingMs(block, Date.now(), live) ?? 0) > 0,
  );
  const now = useForegroundNow(ticking ? 1000 : null);
  const remaining = retryRemainingMs(block, now, live);
  const shouldTick = remaining !== null && remaining > 0;
  if (shouldTick !== ticking) setTicking(shouldTick);
  return (
    <T variant="footnote" tone={block.level === "error" ? "negative" : "secondary"} numberOfLines={1} style={{ flexShrink: 1 }}>
      {retryNoticeText(block, now, live)}
    </T>
  );
}

/** Space above a row: 32 between turns, 12 within one, work lines packed (ux-thread M1). */
function rowGap(row: Extract<TurnRow, { kind: "block" }>) {
  const kind = row.block.kind;
  if (row.nested) return kind === "tool" || kind === "runtime_task" ? 0 : space.sm;
  if (kind === "rotation" || kind === "idle_compaction" || kind === "session_cleared" || kind === "forked") return 0;
  if (kind === "settings_changed") return space.sm;
  if (kind === "user") return row.first ? space["2xl"] : space.md;
  if (kind === "pal_consultation") return space.md;
  if (kind === "turn_end") return space.xs;
  if (kind === "tool" || kind === "runtime_task") return space.xs;
  return space.md;
}

/** One virtual row of the conversation. */
export const TranscriptRow = memo(function TranscriptRow({
  row,
  threadId,
  focused,
  expansions,
  onToggleWork,
  onLoadGap,
}: {
  row: TurnRow;
  threadId: string;
  focused: boolean;
  expansions: Map<string, boolean>;
  onToggleWork: (turnId: string) => void;
  onLoadGap?: () => void;
}) {
  const { colors } = useTheme();
  const [visible, setVisible] = useState(false);
  useViewability(
    useCallback((token) => setVisible(token.isViewable), []),
    "transcript",
  );
  if (row.kind === "gap")
    return (
      <View style={{ paddingTop: space.md, flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <T variant="footnote" tone="secondary" style={{ flexShrink: 1 }}>
          {`${row.skippedRows} earlier ${row.skippedRows === 1 ? "row" : "rows"} in this turn ${row.skippedRows === 1 ? "isn't" : "aren't"} loaded`}
        </T>
        <Tap label="Load the skipped part of this turn" onPress={onLoadGap} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
          <T variant="footnote" style={{ fontWeight: "600" }}>Load</T>
        </Tap>
      </View>
    );
  if (row.kind === "work")
    return (
      <View style={{ paddingTop: space.md }}>
        <WorkSummaryRow label={row.label} failed={row.failed} unknown={row.unknown} expanded={row.expanded} onPress={() => onToggleWork(row.turnId)} />
      </View>
    );
  if (row.kind === "agents")
    return (
      <View style={{ paddingTop: space.md }}>
        <AgentsGroupRow launches={row.launches} threadId={threadId} expanded={row.expanded} onPress={() => onToggleWork(row.turnId)} />
      </View>
    );
  if (row.kind === "processes")
    return (
      <View style={{ paddingTop: space.xs }}>
        <ProcessesRow threadId={row.threadId} tasks={row.tasks} />
      </View>
    );
  if (row.kind === "files")
    return (
      <View style={{ paddingTop: space.md }}>
        <EditedFilesCard threadId={row.threadId} turnId={row.turnId} />
      </View>
    );
  if (row.kind === "memory") return <MemoryReceiptsRow threadId={row.threadId} receipts={row.receipts} />;
  return (
    <View
      style={[
        { paddingTop: rowGap(row) },
        row.nested && {
          marginStart: space.xs,
          paddingStart: space.md,
          borderStartWidth: StyleSheet.hairlineWidth,
          borderColor: colors.line,
        },
      ]}
    >
      <TranscriptBlock
        block={row.block}
        threadId={threadId}
        active={focused && visible}
        expansions={expansions}
        grouped
        thinking={row.thinking}
        signIn={row.signIn}
      />
    </View>
  );
});

/** "12:51 · 3m 43s · $3.52" in the phone's own clock convention; see `turnFooterText`. */
const clockTime = (date: Date) => date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function turnFooter(block: Extract<Block, { kind: "turn_end" }>) {
  return turnFooterText(block, clockTime, workDuration);
}

/** What a settled approval leaves in the transcript: the shared record when there is one, else one plain line. */
function SettledApproval({
  approval,
  decision,
  auto,
  answeredBy,
  threadId,
}: {
  approval: ApprovalRequest;
  decision: ApprovalDecision | null;
  auto?: boolean;
  answeredBy?: Extract<Block, { kind: "approval" }>["answeredBy"];
  threadId: string;
}) {
  const live = threadLive(threadId);
  const secret = secretRequestInput(approval);
  if (secret) return <SecretRequestLine input={secret} decision={decision} />;
  const card = decision ? coordinatorCardLine(approval, decision) : null;
  if (card) return <CoordinatorCardLine parts={card} decision={decision} />;
  const record = requestRecord(approval, decision, live, undefined, answeredBy);
  if (record)
    return (
      <RequestRecordLine record={record}>
        {expiredQuestion(approval, decision) && <ReplyInChat approval={approval} threadId={threadId} />}
      </RequestRecordLine>
    );
  const pick = pickRequestInput(approval);
  if (pick) return <SettledLine icon="viewfinder" text={pickRecordText(pick, decision, live)} tone={decision?.decision === "submit" ? "positive" : "secondary"} />;
  const visual = visualAnswerInput(approval);
  if (visual) return <SettledLine icon="viewfinder" text={answerRowText(visual.title, decision)} />;
  const denied = decision?.decision === "deny";
  const chosen = chosenAnswers(approval, decision);
  if (chosen.length)
    return <SettledLine icon="checkmark.circle.fill" tone="positive" text={`You chose ${chosen.map((answer) => `“${answer}”`).join(", ")}`} />;
  const ended = approvalEndLabel(decision);
  if (questionsFor(approval).length)
    return <SettledLine icon={denied ? "xmark.circle.fill" : "checkmark.circle.fill"} text={ended ? `${ended} question` : denied ? "You declined the question" : "You answered the question"} />;
  const activity = toolLine({ id: approval.id, name: approval.tool_name, input: approval.input }, true);
  const target = activity.kind === "command" ? displayCommand(commandOf(approval.input) || activity.detail, { max: 120 }).text : activity.detail;
  const what = `${activity.verb.toLowerCase()}${target ? ` ${target}` : ""}`;
  return (
    <SettledLine
      icon={denied ? "xmark.circle.fill" : "checkmark.circle.fill"}
      tone={denied ? "secondary" : "positive"}
      text={ended ? `${ended} ${what}` : denied ? `Declined: ${what}` : auto ? `Allowed automatically: ${what}` : `Allowed: ${what}`}
    />
  );
}

/** A question a restart cut off: its options go back as a message instead. */
function ReplyInChat({ approval, threadId }: { approval: ApprovalRequest; threadId: string }) {
  const [sent, setSent] = useState("");
  const question = questionsFor(approval).find((q) => q.options.length && !q.secret);
  if (!question) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingStart: 22 }}>
      {question.options.slice(0, 4).map((option) => (
        <Button
          key={option.label}
          size="medium"
          disabled={!!sent}
          onPress={() => {
            setSent(option.label);
            const sentDraft = questionDraft(approval.id)?.answers;
            void sendFollowUp(threadId, replyInChatMessage(question.title, option.label)).then(() => clearQuestionDraftIfUnchanged(approval.id, sentDraft)).catch((e) => {
              setSent("");
              failedToast(e, "send your answer", { params: { thread_id: threadId } });
            });
          }}
        >
          {sent === option.label ? "Sent" : option.label}
        </Button>
      ))}
    </View>
  );
}

/** The reasoning disclosure: a one-line preview while live, the full text (capped) when opened. */
function Reasoning({ text, thinking, expanded, onToggle }: { text: string; thinking: boolean; expanded: boolean; onToggle: (open: boolean) => void }) {
  const { colors } = useTheme();
  const [all, setAll] = useState(false);
  // A landed find result shows its match, so the line cap lifts for that row.
  const findQuery = useFindQuery();
  const shownAll = all || !!findQuery;
  const last = useMemo(() => text.trim().split("\n").filter(Boolean).at(-1) ?? "", [text]);
  return (
    <View style={{ gap: space.xs }}>
      <Tap
        label={expanded ? "Hide reasoning" : "Show reasoning"}
        expanded={expanded}
        onPress={() => onToggle(!expanded)}
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32, alignSelf: "flex-start" }}
        hitSlop={{ top: 6, bottom: 6 }}
      >
        <Icon name="brain.head.profile" size={14} color={colors.muted} />
        <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }}>
          {thinking ? "Thinking" : "Thought process"}
        </T>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={colors.muted} />
      </Tap>
      {!expanded && thinking && !!last && (
        <T variant="footnote" tone="muted" numberOfLines={1} style={{ paddingStart: 22 }}>
          {last}
        </T>
      )}
      {expanded && (
        <Animated.View
          entering={FadeIn.duration(160)}
          exiting={FadeOut.duration(120)}
          style={{ marginStart: space.xs + 2, paddingStart: space.md, borderStartWidth: StyleSheet.hairlineWidth, borderColor: colors.line, gap: space.xs }}
        >
          <T variant="subhead" tone="secondary" style={{ lineHeight: 22 }} selectable numberOfLines={shownAll ? undefined : 12}>
            <FindText text={text} />
          </T>
          {!shownAll && text.split("\n").length > 12 && (
            <Tap label="Show all reasoning" onPress={() => setAll(true)} style={{ alignSelf: "flex-start", minHeight: 36, justifyContent: "center" }}>
              <T variant="footnote" tone="accent">
                Show all
              </T>
            </Tap>
          )}
        </Animated.View>
      )}
    </View>
  );
}

/** Long-press actions on an answer: Pin, Copy, Quote, New chat, Share, Share as image, Save to note, Regenerate on the last reply and, on a finished turn, Rewind. */
function answerMenu(
  text: string,
  threadId: string,
  seq: number,
  turnId: string | null,
  regenerable = false,
  shareImage?: (markdown: string, threadId?: string, plain?: boolean) => Promise<void>,
  pin?: { messageId: string; pinned: boolean },
  sourceTurnId = "",
): MenuItem[] {
  const source = { threadId, seq, messageId: pin?.messageId ?? "", turnId: sourceTurnId, role: "assistant" as const };
  return [
    ...(pin
      ? [{
          title: pin.pinned ? "Unpin message" : "Pin message",
          icon: pin.pinned ? "pin.slash" as const : "pin" as const,
          onPress: () => void setMessagePin(threadId, pin.messageId, !pin.pinned)
            .then(() => showToast(pin.pinned ? "Unpinned" : "Pinned"))
            .catch((e) => failedToast(e, pin.pinned ? "unpin this message" : "pin this message")),
        }]
      : []),
    {
      title: "Copy",
      icon: "doc.on.doc",
      onPress: () => void Clipboard.setStringAsync(text).then(() => showToast("Copied")),
    },
    { title: "Quote", icon: "quote.bubble", onPress: () => quoteMessage(text, source) },
    { title: "Quote part", icon: "quote.bubble", onPress: () => openQuotePart(text, source) },
    { title: "New chat from message", icon: "square.and.pencil", onPress: () => newChatFromMessage(text, source) },
    { title: "Share…", icon: "square.and.arrow.up", onPress: () => void Share.share({ message: text }) },
    ...(shareImage
      ? [{ title: "Share as image", icon: "square.and.arrow.up" as const, onPress: () => void shareImage(text, threadId) }]
      : []),
    {
      title: "Save to note",
      icon: "note.text.badge.plus",
      onPress: () => {
        const thread = getState().threads.find((candidate) => candidate.id === threadId);
        const body = savedMessageMarkdown(text, thread?.title ?? "", threadId, seq);
        void createNote({ projectId: thread?.project_id ?? null, body })
          .then((note) =>
            showToast("Saved to a new note", {
              title: "Open",
              onPress: () => router.push({ pathname: "/note", params: { id: note.id } }),
            }),
          )
          .catch((e) => failedToast(e, "save the note"));
      },
    },
    ...(regenerable
      ? [{ title: "Regenerate", icon: "arrow.triangle.2.circlepath" as const, onPress: () => void regenerateReply(threadId) }]
      : []),
    ...(turnId
      ? [{ title: "Rewind to before this turn", icon: "backward.end" as const, destructive: true, onPress: () => confirmRewind(threadId, turnId) }]
      : []),
  ];
}

function AgentImage({ block, threadId }: { block: Extract<Block, { kind: "image" }>; threadId: string }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const source = agentImageSource(threadId, block.source);
  const thumb = agentImageThumbnailSource(threadId, block.source);
  return (
    <>
      <Tap label="Image from the agent. Open full screen" onPress={() => setOpen(true)} feedback="none">
        <AuthedImage
          source={thumb ?? source}
          fallbackSource={thumb ? source : undefined}
          accessibilityIgnoresInvertColors
          style={{ width: "100%", height: 240, borderRadius: radius.md, backgroundColor: colors.card }}
          resizeMode="contain"
        />
      </Tap>
      {open && <Lightbox source={source} thumbnailSource={thumb} label="Image from the agent" onClose={() => setOpen(false)} />}
    </>
  );
}

/** A turn that ended in a failure: the words and fix, with the provider's own text behind Show details. */
function TurnFailure({ error, threadId }: { error: string; threadId: string }) {
  const problem = useMemo(() => problemFor(error, "finish this turn", { params: { thread_id: threadId } }), [error, threadId]);
  return <ErrorBanner error={problem} />;
}

export const TranscriptBlock = memo(function TranscriptBlock({
  block,
  threadId,
  active = true,
  expansions,
  grouped = false,
  thinking = block.kind === "assistant" && !block.complete,
  signIn,
}: {
  block: Block;
  threadId: string;
  active?: boolean;
  expansions?: Map<string, boolean>;
  grouped?: boolean;
  /** Still receiving reasoning; a turn's transcript knows this from its tail. */
  thinking?: boolean;
  signIn?: LoginRecipe;
}) {
  const { colors } = useTheme();
  const hoistedQuestions = useContext(HoistedQuestionsContext);
  const shareImage = useShareMessageAsImage();
  const expansionKey = `${block.kind}:${block.id}`;
  // Regenerate shows only on the last settled reply (#252).
  const regenerable = useThreadValue(
    threadId,
    useCallback(
      (snapshot: ThreadState) => block.kind === "assistant" && regenerableTurnId(snapshot.blocks) === block.turnId,
      [block],
    ),
  );
  const pinned = useThreadValue(
    threadId,
    useCallback(
      (snapshot: ThreadState) => block.kind === "assistant" && isMessagePinned(snapshot.pins ?? [], block.messageId),
      [block],
    ),
  );
  const limitPanel = useLimitPanelActive(threadId);
  const duplicateLimitError = useThreadValue(
    threadId,
    useCallback(
      (snapshot: ThreadState) => block.kind === "turn_end" && trailingLimitErrorId(snapshot.blocks) === block.id,
      [block],
    ),
  );
  const [expanded, setExpandedValue] = useState(() => expansions?.get(expansionKey) ?? false);
  const setExpanded = (value: boolean) => {
    expansions?.set(expansionKey, value);
    setExpandedValue(value);
  };
  // The latest streamed text, for Copy while streaming (#1154): the menu's
  // items are captured when it opens, so Copy reads this at tap time instead
  // of closing over the text as it stood at menu-open.
  const liveText = useRef("");
  if (block.kind === "assistant") liveText.current = block.text;
  switch (block.kind) {
    case "user": {
      // Messages between agents and delegated results read as notices, not as the user's own bubble.
      if (threadMessagePart(block.message.parts) || agentResultItems(block.message.parts))
        return (
          <View style={{ gap: space.sm }}>
            {block.message.parts.map((part, index) => (
              <MessagePart key={index} part={part} owner={{ threadId }} />
            ))}
          </View>
        );
      if (block.message.parts.some((part) => part.type === "system_row")) return <SystemRowMessage block={block} threadId={threadId} />;
      return <UserMessageBubble block={block} threadId={threadId} />;
    }
    case "pal_consultation":
      return <PalConsultationRow block={block} threadId={threadId} active={active} />;
    case "assistant": {
      const finalAnswer = grouped && block.complete && block.id.startsWith("answer:");
      const body = (
        <View style={{ gap: space.sm }}>
          {!!block.thinking && <Reasoning text={block.thinking} thinking={thinking} expanded={expanded} onToggle={setExpanded} />}
          {!!block.text && <StreamedMarkdown text={block.text} complete={block.complete} active={active} />}
        </View>
      );
      if (!block.text) return body;
      // While the turn runs, a long-press still quotes what has arrived so
      // far (#39) and copies it (#1154); the settled-only actions wait for
      // the finished answer. Copy sits first, as on a settled answer, and
      // snapshots the text at tap time via liveText.
      const source = { threadId, seq: block.seq, messageId: block.messageId, turnId: block.turnId, role: "assistant" as const };
      const items = block.complete
        ? answerMenu(block.text, threadId, block.seq, finalAnswer ? block.turnId : null, regenerable, shareImage, { messageId: block.messageId, pinned }, block.turnId)
        : [
            {
              title: "Copy",
              icon: "doc.on.doc" as const,
              onPress: () =>
                void copyStreamingReply(
                  () => liveText.current,
                  async (text) => { await Clipboard.setStringAsync(text) },
                  () => showToast("Copied"),
                ),
            },
            { title: "Quote", icon: "quote.bubble" as const, onPress: () => quoteMessage(block.text, source) },
            { title: "Quote part", icon: "quote.bubble" as const, onPress: () => openQuotePart(block.text, source) },
            { title: "New chat from message", icon: "square.and.pencil" as const, onPress: () => newChatFromMessage(block.text, source) },
          ];
      return (
        <ContextMenu items={items} title="Response">
          {({ onLongPress }) => (
            <LongPressArea onLongPress={onLongPress} hint="Long-press for Copy, Share and more">
              {body}
            </LongPressArea>
          )}
        </ContextMenu>
      );
    }
    case "tool":
      return orchestrationRowFor(block, threadId) ?? <ToolWorkRow block={block} threadId={threadId} signIn={signIn} expanded={expanded} onToggle={setExpanded} />;
    case "approval": {
      // A summoned card whose turn ended unanswered reads as its record ("ended with the turn").
      const ended = !block.decision && !threadLive(threadId) && !!requestRecord(block.approval, null, false);
      if (block.decision || ended)
        return <SettledApproval approval={block.approval} decision={block.decision} auto={block.auto} answeredBy={block.answeredBy} threadId={threadId} />;
      // A pending question lives in the sheet above the composer (#599); its
      // place in the transcript keeps one quiet line instead of a second card.
      if (hoistedQuestions.has(block.approval.id))
        return <SettledLine icon="text.bubble" text="Question waiting below." />;
      return <ApprovalPanel approval={block.approval} />;
    }
    case "notice": {
      // Every hook of a call that gave no answer is one row: the cause in a sentence, each hook behind "Show details".
      if (block.hooks) {
        const help = hookWarningHelp(block.hooks);
        return (
          <View style={{ gap: space.xs }}>
            <T variant="footnote" tone="secondary">{block.text}</T>
            {help ? <T variant="footnote" tone="secondary">{help}</T> : null}
            <Details text={hookWarningDetails(block.hooks)} />
          </View>
        );
      }
      // A harness switch record expands to its handoff summary and carried facts (#218).
      const switched = harnessSwitchNotice(block.data);
      if (switched) {
        return (
          <View style={{ gap: space.xs }}>
            <T variant="footnote" tone="secondary">{block.text}</T>
            <Details text={harnessSwitchDetails(switched)} />
          </View>
        );
      }
      // A thread waiting for its account's limit to reset offers Continue now and Cancel until the wait ends.
      if (accountNotice(block.data)?.kind === "account_wait") return <AccountWaitRow threadId={threadId} text={block.text} />;
      if (isRetryNotice(block.data)) return <RetryNoticeLine block={block} threadId={threadId} />;
      // A fork notice ("Forked to satyamas") offers the new thread, on the machine that holds it.
      const fork = block.data ? forkNotice(block.data) : null;
      const open = fork?.threadId ?? null;
      return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <T variant="footnote" tone={block.level === "error" ? "negative" : "secondary"} style={{ flexShrink: 1 }}>
            {fork ? forkNoticeText(fork, block.text) : block.text}
          </T>
          {open ? (
            <Tap label={`Open the thread on ${fork!.machineName}`} onPress={() => router.push({ pathname: "/thread/[id]", params: { id: open } })} style={{ minHeight: 36, justifyContent: "center" }}>
              <T variant="footnote" tone="accent">Open</T>
            </Tap>
          ) : null}
        </View>
      );
    }
    case "runtime_task":
      return <TaskWorkRow task={block.task} />;
    case "turn_end":
      return (
        <View style={{ gap: space.xs }}>
          {block.error && !(limitPanel && duplicateLimitError) && <TurnProblemLine threadId={threadId} error={block.error} problem={block.problem} fallback={<TurnFailure error={block.error} threadId={threadId} />} />}
          <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"], lineHeight: 28 }}>
            {turnFooter(block)}
          </T>
        </View>
      );
    case "outside_repo_changed":
      return <OutsideChangeRow block={block} threadId={threadId} />;
    case "outside_edits_detected":
      return <OutsideEditsRow block={block} />;
    case "browser_open":
      return <PageRow block={block} threadId={threadId} />;
    case "pull_request":
      return <PrLinkCard link={block.link} threadId={threadId} />;
    case "rotation":
      return <RotationRow block={block} threadId={threadId} />;
    case "idle_compaction":
      return <IdleCompactionRow block={block} />;
    case "session_cleared":
      return <SessionClearedRow />;
    case "forked":
      return <ForkedRow block={block} />;
    case "settings_changed":
      return <SettingsChangedRow block={block} threadId={threadId} />;
    case "history":
      return <HistoryRow block={block} />;
    case "reverted":
      return <RewindRow block={block} />;
    case "context_changed":
      return <ContextChangedRow block={block} />;
    case "agent_updated":
      return <AgentUpdatedRow block={block} />;
    case "visual":
      return <InlineVisual block={block} threadId={threadId} />;
    case "image":
      return <AgentImage block={block} threadId={threadId} />;
  }
});

const StreamedMarkdown = memo(function StreamedMarkdown({
  text,
  complete,
  active,
}: {
  text: string;
  complete: boolean;
  active: boolean;
}) {
  const shown = useStreamedText(text, complete, active);
  return <Markdown chat text={shown} settled={complete} />;
});

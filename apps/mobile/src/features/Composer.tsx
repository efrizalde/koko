import { MagicProgress } from "../ui/MagicLoading";
import { recordReplyStyleText } from "../state/replySuggestions";
import {
  buildStructuredTextParts,
  convertTypedSlashSkills,
  extractPalMentions,
  partToken,
  structuredSegments,
} from "../../../../packages/koko-client/src/composerTokens";
import { activePalConsultations } from "../../../../packages/koko-client/src/transcript";
import { parseKokoMention } from "../../../../packages/koko-client/src/userInput";
import { useLists } from "../state/useLists";
import { threadReferenceLabel } from "../../../../packages/koko-client/src/threadReferences";
import * as DocumentPicker from "expo-document-picker";
import { randomUUID } from "expo-crypto";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { ComposerCamera } from "./ComposerCamera";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  TextInput,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import {
  clearComposerSeed,
  clearContext,
  setDraft,
  useComposerSeed,
  useContextParts,
  useDraft,
} from "../state/draft";
import {
  type ContentPart,
  type Thread,
  type SkillInfo,
  type UserMessage,
} from "../state/protocol";
import {
  advanceMentionContinuation,
  composerTrigger,
  isCompletedMentionAt,
  replaceComposerTrigger,
  insertComposerPart,
  type MentionContinuation,
} from "../state/capabilities";
import { inlineTokenSources, isInlinePart, partTokenKind, pickedToken, sameReference } from "../state/inlineMessage";
import {
  appendDraftAttachments,
  assembleMessageParts,
  attachmentMediaType,
  attachmentReferences,
  mergeRestoredDraftAttachments,
  type AttachmentMention,
  type DraftAttachment,
} from "../state/attachmentMentions";
import { TokenGlyph } from "./InlineToken";
import { threadLinksInText } from "../../../../packages/koko-client/src/threadReferences";
import { majorityDirection } from "../../../../packages/koko-client/src/textDirection";
import { ComposerSuggestions } from "./ComposerSuggestions";
import { openSideChat } from "./sideChatActions";
import { sideChatRefusal } from "../state/sideChatModel";
import { Alert } from "../ui/Alert";
import { forkDraftRefusal, lastReplyFork } from "../../../../packages/koko-client/src/forkCommand";
import { canCompactThread } from "../../../../packages/koko-client/src/compaction";
import { BranchNotice } from "./BranchNotice";
import { ComposerControls } from "./ComposerControls";
import {
  loadThread,
  problemFor,
  rpc,
  selectThreads,
  supportsSessionClear,
  supportsThreadPalMentions,
  useAppValue,
  useMachineView,
  useThreadValue,
} from "../state/runtime";
import {
  recordRecentPalMentions,
  setPendingReplyConsultation,
  stopPalConsultation,
  takePendingReplyConsultation,
  usePalForThread,
  usePals,
} from "../state/pals";
import { clearPalDraft, loadPalDraft, savePalDraft } from "../state/palDrafts";
import { sendWithPending } from "../state/pendingSends";
import { ConsultationPalAvatar } from "./PalConsultationRow";
import { BorrowedPins } from "../../../../packages/koko-client/src/borrowedPin";
import type { ErrorValue } from "../ui/Problem";
import {
  assetExists,
  pinBorrowedAssets,
  resolvedOwnerMachine,
  transferAsset,
  uploadAsset,
  type RequestOwner,
} from "../state/machineRequests";
import {
  addPromptStash,
  discardPromptStash,
  PROMPT_STASH_LIMIT,
  removePromptStash,
  restorePromptStash,
  stashAttachmentAction,
  stashPreview,
  usePromptStash,
  type PromptStashEntry,
} from "../state/promptStash";
import { showToast } from "../ui/Toast";
import * as Clipboard from "expo-clipboard";
import { promptLinkHref, PROMPT_LINK_MAX } from "../../../../packages/koko-client/src/promptLinks";
import {
  attachmentQueue,
  MAX_ATTACHMENT_BYTES,
  stageAttachment,
  sweepStagedAttachments,
  useAttachmentUploads,
  type AttachmentUpload,
} from "../state/attachmentUploads";
import { UploadFailedError } from "../state/attachmentUploadsModel";
import { Busy } from "../ui/Busy";
import { EdgeFadeScroll } from "../ui/EdgeFadeScroll";
import { useMachineTarget } from "../state/machineTarget";
import {
  Button,
  ErrorBanner,
  Icon,
  IconButton,
  styles,
  T,
  Tap,
  type Tone,
} from "../ui/primitives";
import {
  adjustFoldedPastes,
  draftWithPasteSentinels,
  expandFoldedPastes,
  foldableSeed,
  pastePreview,
  pastedTextName,
  scanLargePaste,
  withPasteInline,
  type FoldedPaste,
} from "../state/largePaste";
import { formatBytes } from "../../../../packages/koko-client/src/textPreview";
import { count } from "../state/format";
import {
  gutter,
  inputSelection,
  maxScale,
  radius,
  space,
  useTextScale,
  useTheme,
  useType,
} from "../ui/theme";
import { useMaterial } from "../ui/useMaterial";
import { MenuPanel, type MenuItem } from "../ui/ActionMenu";
import { measureTrigger } from "../ui/measure";
import { providerDisplayName } from "../state/protocol";
import { SendButton } from "./ComposerControls";
import type { ThreadState } from "../state/transcript";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  FadeIn,
  FadeOut,
  LinearTransition,
  useAnimatedStyle,
  useAnimatedRef,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withSpring,
} from "react-native-reanimated";
import {
  measureSendView,
  useSendTransition,
} from "../components/liquid/SendTransition";
import {
  sendPartKey,
  type SendRect,
  type SendReceipt,
  type SendSource,
} from "../state/sendTransition";
import { imageSource, thumbnailSource } from "./MessagePart";
import { AuthedImage } from "../ui/AuthedImage";
import {
  MAX_ATTACHMENT_BYTES_PER_MESSAGE,
  MAX_ATTACHMENTS_PER_MESSAGE,
  budgetLabel,
  formatBudgetBytes,
} from "../../../../packages/koko-client/src/attachmentBudget";
import { admitFiles, admitSeededParts, draftBudgetUsage } from "../state/attachmentBudgetModel";
import { recordingCap, videoAttachment } from "../state/cameraRecordingModel";
import { AttachmentTextPreview } from "./AttachmentTextPreview";
import { PdfPreviewModal } from "./PdfViewer";
import { isPdfAttachment, isTextAttachment } from "../../../../packages/koko-client/src/mediaTypes";
import { mergeRestoreText } from "../../../../packages/koko-client/src/questionDrafts";
import {
  MorphingMenu,
  type MenuOrigin,
} from "../components/liquid/MorphingMenu";
import {
  clearQuoteChips,
  quoteChipJumpAvailable,
  quoteChipLabel,
  quoteChipPreview,
  quoteChipsFor,
  removeQuoteChip,
  restoreQuoteChips,
  serializeQuoteChips,
  setQuoteChipComment,
  subscribeQuoteChips,
  takeQuoteChips,
  type QuoteChip,
} from "../state/quoteChipsModel";
import { ensureQuoteChipsPersistence } from "../state/quoteChips";
import { draftCarryTarget } from "../../../../packages/koko-client/src/continueOn";
import { ensureMovedDraftCarry } from "../state/movedDraft";
import {
  carryMovedDraft,
  hasMovedDraft,
  type DraftSnapshot,
  mergeMovedDraft,
  subscribeMovedDrafts,
  takeMovedDraft,
} from "../state/movedDraftModel";
import {
  activePalMentionChips,
  clearSentText,
  failedSendTextRestore,
  hasNewerDraft,
  mergedAfterFailedSend,
  shouldDirectSendWithPals,
  shouldStopConsultationsWhenIdle,
  stripMentionToken,
  withoutSentItems,
} from "../state/composerDraftModel";
import { requestPinJump } from "../state/pinsModel";
import { claimFilePaste, releaseFilePasteFocus, type FilePasteEvent } from "../state/filePaste";
import { problemText } from "../state/problems";
import {
  attachmentChipMaxWidth,
  chipFileName,
  composerHeightCaps,
  composerInputLabel,
  draftPartIcon,
  draftPartOverlayIcon,
  showAttachmentBudget,
} from "../state/composerLayout";

/** The composer plate radius (DESIGN.md); chips nest inside it at `radius.md`. */
const COMPOSER_PLATE_RADIUS = 24;
/** Attachment and upload thumbnails: compact enough for two rows in the tray. */
const ATTACHMENT_THUMB = 64;

const COMPOSER_REFLOW = LinearTransition.springify()
  .duration(300)
  .dampingRatio(0.8);
const ATTACH_ENTER = FadeIn.duration(140);
const ATTACH_EXIT = FadeOut.duration(120);
const selectCommands = (state: ThreadState) => state.providerCommands;
const selectBlocks = (state: ThreadState) => state.blocks;

/** "Reply to Claude…": the agent's short name. */
const agentName = (kind: Thread["provider"]["kind"]) => providerDisplayName(kind).replace(/ Code$/, "");

function contextLabel(part: ContentPart) {
  if (part.type === "thread_reference") return threadReferenceLabel(part);
  if (part.type === "pull_request_reference") return `#${part.number} ${part.title}`;
  if (part.type === "mention") return part.display_name || part.name;
  if (part.type === "skill" || part.type === "attachment") return part.name;
  if (part.type === "file_mention") return part.path;
  return "Attachment";
}

/**
 * A chip's file name: the stem truncates, the extension stays whole, so a
 * long name still says what kind of file it is. The chip's own label
 * carries the full name for screen readers.
 */
function ChipFileName({ name, tone }: { name: string; tone?: Tone }) {
  const { stem, extension } = chipFileName(name);
  if (!extension)
    return (
      <T variant="footnote" numberOfLines={1} tone={tone} style={{ flexShrink: 1 }}>
        {name}
      </T>
    );
  return (
    <View style={{ flexDirection: "row", flexShrink: 1, minWidth: 0 }}>
      <T variant="footnote" numberOfLines={1} tone={tone} style={{ flexShrink: 1 }}>
        {stem}
      </T>
      <T variant="footnote" numberOfLines={1} tone={tone} style={{ flexShrink: 0 }}>
        {extension}
      </T>
    </View>
  );
}

/**
 * A paste carrying thread links: each link becomes its chip token and part.
 * Returns null when the edit inserted no link (typing, deletion, plain paste).
 */
function convertPastedThreadLinks(
  previous: string,
  next: string,
  selected: readonly ContentPart[],
): { text: string; parts: ContentPart[]; caret: number } | null {
  let start = 0;
  const max = Math.min(previous.length, next.length);
  while (start < max && previous[start] === next[start]) start++;
  let tail = 0;
  while (tail < max - start && previous[previous.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  const end = next.length - tail;
  if (end - start <= 1) return null;
  const links = threadLinksInText(next.slice(start, end));
  if (!links.length) return null;
  const parts = [...selected];
  let text = next;
  let caret = end;
  for (const link of [...links].reverse()) {
    const part: ContentPart = {
      type: "thread_reference",
      thread_id: link.threadId,
      title: link.title || "Untitled thread",
      ...(link.agent ? { agent: link.agent } : {}),
      ...(link.folder ? { folder: link.folder } : {}),
    };
    const token = pickedToken(part, parts) ?? `@"${part.title}"`;
    const at = start + link.start;
    text = text.slice(0, at) + token + " " + text.slice(start + link.end);
    caret = at + token.length + 1;
    if (!parts.some((p) => sameReference(p, part))) parts.push(part);
  }
  return { text, parts, caret };
}

/**
 * One picked file while it pre-uploads (#395): the chip is there from the
 * pick, quiet at rest, with its state on the chip itself. Uploading shows a
 * spinner and a progress hairline; a failure turns the chip into its own
 * retry (the staged copy is kept, completed files are untouched); the
 * corner x cancels the transfer and cleans the staged copy up.
 */
function UploadChip({
  entry,
  hidden,
  busy,
  reduced,
  windowWidth,
  registerView,
  onRetry,
  onCancel,
  onPreview,
}: {
  entry: AttachmentUpload;
  hidden: boolean;
  busy: boolean;
  reduced: boolean;
  windowWidth: number;
  registerView: (view: View | null) => void;
  onRetry: () => void;
  onCancel: () => void;
  onPreview: () => void;
}) {
  const { colors } = useTheme();
  const reportedType = entry.meta.mimeType ?? entry.result?.media_type ?? "";
  const isImage =
    reportedType.startsWith("image/") ||
    (attachmentMediaType(entry.meta.name, reportedType).startsWith("image/") &&
      /\.(png|jpe?g|gif|webp|heic|heif|jfif|bmp|tiff?)$/i.test(entry.meta.name));
  const isText =
    entry.state === "done" &&
    !!entry.result &&
    isTextAttachment(entry.result.name, entry.result.media_type);
  const isPdf =
    entry.state === "done" &&
    !!entry.result &&
    !!entry.meta.owner?.threadId &&
    isPdfAttachment(entry.result.name, entry.result.media_type);
  const canPreview = isText || isPdf;
  const mention = `@${entry.meta.label}`;
  const label =
    entry.state === "failed"
      ? `${entry.meta.name} (${mention}) couldn't attach. Tap to try again`
      : entry.state === "done"
        ? canPreview
          ? `Preview ${entry.meta.name} (${mention})`
          : `Remove ${entry.meta.name} (${mention})`
        : `Attaching ${entry.meta.name} (${mention})`;
  return (
    <Animated.View
      style={{ opacity: hidden ? 0 : 1 }}
      layout={reduced || hidden || busy ? undefined : COMPOSER_REFLOW}
      entering={hidden ? undefined : ATTACH_ENTER}
      exiting={busy ? undefined : ATTACH_EXIT}
    >
      <View
        collapsable={false}
        ref={registerView}
        style={{
          borderRadius: radius.md,
          borderCurve: "continuous",
          backgroundColor: entry.state === "failed" ? colors.surface : colors.raised,
          borderWidth: entry.state === "failed" ? 1 : 0,
          borderColor: colors.negative,
          overflow: "hidden",
          ...(isImage
            ? { width: ATTACHMENT_THUMB, height: ATTACHMENT_THUMB }
            : { maxWidth: attachmentChipMaxWidth(windowWidth) }),
        }}
      >
        <Tap
          label={label}
          disabled={busy || entry.state === "queued" || entry.state === "uploading"}
          onPress={() => {
            if (entry.state === "failed") onRetry();
            else if (canPreview) onPreview();
            else if (entry.state === "done") onCancel();
          }}
          style={
            isImage
              ? { width: ATTACHMENT_THUMB, height: ATTACHMENT_THUMB }
              : { paddingLeft: space.md, paddingRight: 36, paddingVertical: space.sm }
          }
        >
          {isImage ? (
            <AuthedImage
              // The staged copy is deleted once the upload lands; the chip
              // then shows the asset's thumbnail, falling back to the asset.
              source={entry.state === "done" && entry.result ? (thumbnailSource(entry.result, entry.meta.owner) ?? imageSource(entry.result, undefined, entry.meta.owner)) : { uri: entry.meta.uri }}
              fallbackSource={entry.state === "done" && entry.result ? imageSource(entry.result, undefined, entry.meta.owner) : undefined}
              accessibilityLabel={entry.meta.name}
              style={{ width: ATTACHMENT_THUMB, height: ATTACHMENT_THUMB, borderRadius: radius.md, opacity: entry.state === "failed" ? 0.55 : 1 }}
              resizeMode="cover"
            />
          ) : (
            <View style={styles.line}>
              <Icon
                name={
                  entry.state === "failed"
                    ? "exclamationmark.arrow.triangle.2.circlepath"
                    : draftPartIcon({
                        type: "attachment",
                        name: entry.result?.name ?? entry.meta.name,
                        media_type: entry.result?.media_type ?? entry.meta.mimeType,
                      })
                }
                size={15}
                color={entry.state === "failed" ? colors.negative : colors.secondary}
              />
              <ChipFileName name={entry.meta.name} tone={entry.state === "failed" ? "negative" : undefined} />
              <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1, minWidth: 0 }}>
                {mention}
              </T>
            </View>
          )}
          {(entry.state === "queued" || entry.state === "uploading") && (
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                top: 0, right: 0, bottom: 0, left: 0,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: `${colors.surface}66`,
              }}
            >
              <Busy size="small" accessibilityLabel={`Attaching ${entry.meta.name}`} />
            </View>
          )}
          {entry.state === "failed" && isImage && (
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                top: 0, right: 0, bottom: 0, left: 0,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <View
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: radius.full,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: colors.surface,
                }}
              >
                <Icon name="exclamationmark.arrow.triangle.2.circlepath" size={16} color={colors.negative} />
              </View>
            </View>
          )}
          {isImage && (
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: 3,
                bottom: 3,
                borderRadius: radius.full,
                paddingHorizontal: 6,
                paddingVertical: 2,
                backgroundColor: colors.surface,
              }}
            >
              <T variant="caption">{mention}</T>
            </View>
          )}
          {entry.state === "uploading" && entry.progress !== undefined && (
            <View
              pointerEvents="none"
              style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
            >
              <MagicProgress compact fraction={entry.progress} />
            </View>
          )}
        </Tap>
        <Tap
          label={`Cancel ${entry.meta.name}`}
          disabled={busy}
          onPress={onCancel}
          hitSlop={10}
          style={
            isImage
              ? {
                  position: "absolute",
                  right: 2,
                  top: 2,
                  minWidth: 28,
                  minHeight: 28,
                  borderRadius: radius.full,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: colors.surface,
                }
              : {
                  position: "absolute",
                  right: 0,
                  top: 0,
                  bottom: 0,
                  minWidth: 32,
                  paddingHorizontal: space.sm,
                  alignItems: "center",
                  justifyContent: "center",
                }
          }
        >
          <Icon name="xmark" size={12} color={colors.secondary} />
        </Tap>
      </View>
    </Animated.View>
  );
}

/**
 * One citation chip above the composer (#39): the quote's first line and
 * whose message it came from. Tapping the face jumps back to the source
 * passage; the pencil opens the comment editor (the comment lives in the
 * draft store as it is typed, so closing the editor never discards it);
 * the x removes the chip. Chips and comments persist on the device across
 * restarts; a chip whose source thread is gone keeps its face, comment,
 * and send, with no jump control and the source line saying so.
 */
function QuoteChipRow({
  chip,
  draftKey,
  currentThreadId,
  sourceAvailable,
  editing,
  onEdit,
}: {
  chip: QuoteChip;
  draftKey: string;
  currentThreadId?: string;
  /** False when the source thread is gone: the chip still sends, only the jump back goes away. */
  sourceAvailable: boolean;
  editing: boolean;
  onEdit: () => void;
}) {
  const { colors, dark } = useTheme();
  const type = useType();
  const jump = () => {
    requestPinJump(chip.sourceThreadId, {
      message_id: chip.sourceMessageId,
      turn_id: chip.sourceTurnId,
      seq: chip.sourceSeq,
      role: chip.role,
      preview: quoteChipPreview(chip.text),
      pinned_at: "",
    });
    if (chip.sourceThreadId !== currentThreadId)
      router.push({ pathname: "/thread/[id]", params: { id: chip.sourceThreadId } });
  };
  return (
    <View
      style={{
        borderRadius: radius.md,
        borderCurve: "continuous",
        backgroundColor: colors.raised,
        paddingHorizontal: space.md,
        paddingVertical: space.xs,
        gap: 2,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Icon name="quote.bubble" size={15} color={colors.secondary} />
        {sourceAvailable ? (
          <Tap
            label="Jump to the quoted message"
            onPress={jump}
            style={{ flex: 1, minHeight: 44, justifyContent: "center" }}
          >
            <T variant="footnote" numberOfLines={1}>
              {quoteChipPreview(chip.text)}
            </T>
            <T variant="caption" tone="secondary" numberOfLines={1}>
              {quoteChipLabel(chip)}
            </T>
          </Tap>
        ) : (
          // No jump to offer, so no control pretending at one: the face
          // stays plain readable text (a disabled Tap would dim the quote).
          <View style={{ flex: 1, minHeight: 44, justifyContent: "center" }}>
            <T variant="footnote" numberOfLines={1}>
              {quoteChipPreview(chip.text)}
            </T>
            <T variant="caption" tone="secondary" numberOfLines={1}>
              {quoteChipLabel(chip, false)}
            </T>
          </View>
        )}
        <Tap
          label={chip.comment ? "Edit comment on this quote" : "Add a comment on this quote"}
          onPress={onEdit}
          hitSlop={8}
          style={{ minWidth: 36, minHeight: 36, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="pencil" size={15} color={editing || chip.comment ? colors.accent : colors.secondary} />
        </Tap>
        <Tap
          label="Remove quote"
          onPress={() => removeQuoteChip(draftKey, chip.id)}
          hitSlop={8}
          style={{ minWidth: 36, minHeight: 36, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="xmark" size={13} color={colors.secondary} />
        </Tap>
      </View>
      {!!chip.comment && !editing && (
        <T variant="footnote" tone="secondary" style={[{ paddingStart: 23 }, majorityDirection(chip.comment) === "rtl" ? { writingDirection: "rtl" as const, textAlign: "right" as const } : null]}>
          {chip.comment}
        </T>
      )}
      {editing && (
        <View style={{ paddingStart: 23, gap: space.xs }}>
          <TextInput
            accessibilityLabel="Comment on this quote"
            placeholder="Your comment on this quote…"
            placeholderTextColor={colors.secondary}
            keyboardAppearance={dark ? "dark" : "light"}
            maxFontSizeMultiplier={maxScale("body")}
            value={chip.comment}
            onChangeText={(value) => setQuoteChipComment(draftKey, chip.id, value)}
            multiline
            autoFocus
            style={[type.body, { color: colors.ink, minHeight: 36, maxHeight: 110, paddingVertical: 6 }, majorityDirection(chip.comment) === "rtl" ? { writingDirection: "rtl" as const, textAlign: "right" as const } : null]}
          />
          <Tap
            label="Save comment"
            onPress={onEdit}
            style={{ alignSelf: "flex-end", minHeight: 36, justifyContent: "center", paddingHorizontal: 8 }}
          >
            <T variant="footnote" tone="accent">
              Save
            </T>
          </Tap>
        </View>
      )}
    </View>
  );
}

export const Composer = memo(function Composer({
  thread,
  onSend,
  onSteer,
  chatOnly = false,
  onStop,
  stopping,
  disabled,
  prompt,
  autoFocus,
  promptAttachments,
  onPromptConsumed,
  restoreLines,
  onRestoreConsumed,
  onDraftChange,
  onTyped,
  focusOnOpen,
  onReveal,
  placeholder: placeholderOverride,
  blockedReason,
}: {
  thread?: Thread | null;
  onSend: (message: UserMessage) => Promise<SendReceipt | void>;
  onSteer?: (message: UserMessage) => Promise<SendReceipt | void>;
  /** A Pal chat: a chat with a person, so no model, permission, send mode or workspace controls. */
  chatOnly?: boolean;
  onStop?: () => void;
  /** A stop is already pending: the stop control reads disabled "Stopping…". */
  stopping?: boolean;
  disabled?: boolean;
  prompt?: string;
  autoFocus?: boolean;
  /** Attachments that come back with `prompt` (editing a message that was not sent). */
  promptAttachments?: ContentPart[];
  onPromptConsumed?: () => void;
  /** Answers restored from expired questions: merged after the current text, never replacing it. */
  restoreLines?: string[];
  onRestoreConsumed?: () => void;
  /** The composer's whole unsent draft, after every change (programmatic ones included). */
  onDraftChange?: (draft: DraftSnapshot) => void;
  /** The user changed the text by hand (typing, pasting, deleting); not called for sends, restores or prompts. */
  onTyped?: (text: string) => void;
  /** Replaces the context placeholder (a finished subagent says so). */
  placeholder?: string;
  /**
   * Why this thread cannot take a message, spoken with the input name.
   * Separate from the placeholder, which may instead invite a message
   * (a working subagent), so the invitation is never spoken as a reason.
   */
  blockedReason?: string;
  focusOnOpen?: boolean;
  onReveal?: () => void;
}) {
  const { colors, dark } = useTheme();
  const type = useType();
  const { textScale } = useTextScale();
  const { width: windowWidth, height: windowHeight, fontScale } = useWindowDimensions();
  const keyboardHeight = useKeyboardState((state) =>
    state.isVisible ? state.height : 0,
  );
  const caps = composerHeightCaps(windowHeight, keyboardHeight);
  const { solid } = useMaterial();
  const reduced = useReducedMotion();
  const sendTransition = useSendTransition();
  const inputBounds = useRef<View>(null);
  const attachmentViews = useRef(new Map<string, View>());
  const attachmentUris = useRef(new Map<string, string>());
  const inputContentHeight = useRef(22);
  const sendLock = useRef(false);
  const [departed, setDeparted] = useState(false);
  const modeButton = useRef<View>(null);
  const [modeOrigin, setModeOrigin] = useState<SendRect | null>(null);
  const [modeOpen, setModeOpen] = useState(false);
  const recoil = useSharedValue(1);
  const composerMotion = useAnimatedStyle(() => ({
    transform: [{ scale: recoil.get() }],
  }));
  const addButton = useAnimatedRef<View>();
  const composerBounds = useRef<View>(null);
  const attachmentScroll = useRef<ScrollView>(null);
  const [cameraOrigin, setCameraOrigin] = useState<SendRect | null>(null);
  const [landingAsset, setLandingAsset] = useState<string | null>(null);
  const pendingLanding = useRef<{
    key: string;
    resolve: (rect: SendRect | null) => void;
  } | null>(null);
  const finishCamera = useCallback(() => {
    setCameraOrigin(null);
    setLandingAsset(null);
  }, []);
  useEffect(
    () => () => {
      pendingLanding.current?.resolve(null);
      pendingLanding.current = null;
    },
    [],
  );
  async function openCamera() {
    Keyboard.dismiss();
    const rect = await measureSendView(composerBounds.current);
    if (rect) setCameraOrigin(rect);
  }
  async function landPhoto(uri: string): Promise<SendRect | null> {
    return landCapture({
      uri,
      name: `Photo-${Date.now()}.jpg`,
      mimeType: "image/jpeg",
      label: "Photo",
    });
  }
  async function landVideo(uri: string, size?: number): Promise<SendRect | null> {
    const { name, mimeType } = videoAttachment(uri, Date.now());
    return landCapture({ uri, name, mimeType, size, label: "Video" });
  }
  // A camera capture joins the draft like a picked file: admitted against
  // the same budget before it stages, refused with its size named.
  async function landCapture(capture: {
    uri: string;
    name: string;
    mimeType: string;
    size?: number;
    label: string;
  }): Promise<SendRect | null> {
    const admission = admitFiles(
      draftBudgetUsage(
        attachments.map((entry) => entry.part),
        uploads.map((entry) => ({ size: entry.result?.size ?? entry.meta.size })),
      ),
      [{ name: capture.label, size: capture.size }],
    );
    if (admission.refused.length)
      throw new Error(
        capture.size !== undefined
          ? `That ${capture.label.toLowerCase()} is ${formatBudgetBytes(capture.size)}. ${admission.refused[0]!.reason}`
          : admission.refused[0]!.reason,
      );
    const entry = await stageAttachment(
      queueKey,
      {
        uri: capture.uri,
        name: capture.name,
        mimeType: capture.mimeType,
        ...(capture.size !== undefined ? { size: capture.size } : {}),
      },
      uploadOwner,
      attachments.flatMap((entry) => (entry.label ? [entry.label] : [])),
    );
    setLandingAsset(entry.id);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingLanding.current = null;
        resolve(null);
      }, 1000);
      pendingLanding.current = {
        key: `upload:${entry.id}`,
        resolve: (rect) => {
          clearTimeout(timer);
          resolve(rect);
        },
      };
      // The chip appears from the queue; nudge the scroll so it can be measured.
      attachmentScroll.current?.scrollToEnd({ animated: false });
      requestAnimationFrame(() => requestAnimationFrame(measureLanding));
    });
  }
  function measureLanding() {
    const pending = pendingLanding.current;
    if (!pending) return;
    void measureSendView(attachmentViews.current.get(pending.key) ?? null).then(
      (rect) => {
        if (!rect || pendingLanding.current !== pending) return;
        pendingLanding.current = null;
        pending.resolve(rect);
      },
    );
  }
  const [addOrigin, setAddOrigin] = useState<MenuOrigin | null>(null);
  const afterAddClose = useRef<(() => void) | null>(null);
  const finishAddClose = useCallback(() => {
    setAddOrigin(null);
    const action = afterAddClose.current;
    afterAddClose.current = null;
    action?.();
  }, []);
  function chooseAddAction(action: () => void) {
    if (afterAddClose.current) return;
    afterAddClose.current = action;
    setAdding(false);
  }
  const draft = useDraft();
  // Attachments are uploaded to the machine that will own the thread: the thread's own, or the one
  // the new chat is sent to (a send queued for an offline machine uploads to the member it queues on).
  // Home's list (the same machine filter), so the draft's project is found while the paired computer is away.
  const { projects } = useLists();
  const machineTarget = useMachineTarget(
    thread ? undefined : projects.find((p) => p.id === draft.projectId),
  );
  const uploadOwner: RequestOwner = thread
    ? { threadId: thread.id }
    : machineTarget.chosen
      ? { machineId: machineTarget.chosen.machineId }
      : {};
  // Picked files pre-upload while composing (#395); the queue outlives this
  // view and its manifest survives the app being killed.
  const queueKey = thread ? `thread:${thread.id}` : "new";
  const uploads = useAttachmentUploads(queueKey);
  useEffect(() => {
    sweepStagedAttachments();
  }, []);
  const [text, setText] = useState("");
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [requestedSelection, setRequestedSelection] = useState<{
    start: number;
    end: number;
  }>();
  const moveCaret = useCallback((caret: number) => {
    const next = { start: caret, end: caret };
    setSelection(next);
    setRequestedSelection(next);
  }, []);
  const [dismissed, setDismissed] = useState("");
  const commands = useThreadValue(thread?.id ?? "", selectCommands);
  const blocks = useThreadValue(thread?.id ?? "", selectBlocks);
  const [selectedParts, setSelectedParts] = useState<ContentPart[]>([]);
  // The `@` whose picker is open, so typing spaces in a multi-word name
  // keeps it open. Cleared when the caret leaves that query, a pick lands,
  // or the picker is dismissed, so an old `@` or completed chip never reopens.
  const [mentionContinuation, setMentionContinuation] = useState<
    MentionContinuation | null
  >(null);
  const activeContinuation =
    selection.start === selection.end
      ? advanceMentionContinuation(mentionContinuation, text, selection.start)
      : null;
  const pickedAtTokens = useMemo(
    () =>
      selectedParts
        .map((part) => partToken(part))
        .filter((token): token is string => !!token && token.startsWith("@")),
    [selectedParts],
  );
  const rawTrigger = composerTrigger(
    text,
    selection,
    activeContinuation?.start ?? null,
  );
  const trigger =
    rawTrigger?.marker === "@" &&
    isCompletedMentionAt(text, selection.start, rawTrigger.start, pickedAtTokens)
      ? null
      : rawTrigger;
  const triggerKey = trigger ? `${trigger.start}:${trigger.marker}` : "";
  const suggestionsOpen = Boolean(trigger && triggerKey !== dismissed && !disabled);
  useEffect(() => {
    if (dismissed && dismissed !== triggerKey) setDismissed("");
  }, [dismissed, triggerKey]);
  const clearMentionContinuation = useCallback(() => setMentionContinuation(null), []);
  const clampedCaret = Math.max(0, Math.min(selection.start, text.length));
  const nextContinuation: MentionContinuation | null =
    suggestionsOpen && trigger?.marker === "@"
      ? {
          start: trigger.start,
          end:
            activeContinuation && activeContinuation.start === trigger.start
              ? Math.max(activeContinuation.end, clampedCaret)
              : clampedCaret,
          text,
        }
      : null;
  const nextStart = nextContinuation?.start ?? null;
  const nextEnd = nextContinuation?.end ?? null;
  const nextText = nextContinuation?.text ?? null;
  useEffect(() => {
    const next =
      nextStart !== null && nextEnd !== null && nextText !== null
        ? { start: nextStart, end: nextEnd, text: nextText }
        : null;
    setMentionContinuation((prev) =>
      prev?.start === next?.start &&
      prev?.end === next?.end &&
      prev?.text === next?.text
        ? prev
        : next,
    );
  }, [nextStart, nextEnd, nextText]);
  const [adding, setAdding] = useState(false);
  // Draft attachments carry their stable `@image1` label with them (#244);
  // pre-uploads carry theirs in the queue manifest, across remounts.
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  // Very large pastes folded out of the draft (#41): each chip is anchored
  // where it was pasted and sends as pasted text content from there. The
  // notice names the newest fold until it is kept or put back inline.
  const [foldedPastes, setFoldedPastes] = useState<FoldedPaste[]>([]);
  const [pasteNoticeId, setPasteNoticeId] = useState<string | null>(null);
  const [previewingAttachment, setPreviewingAttachment] = useState<number | null>(null);
  const [previewingUpload, setPreviewingUpload] = useState<string | null>(null);
  // The live draft, readable from a send that waited: when it completes it
  // clears only its own snapshot, never a newer draft typed meanwhile.
  const draftRef = useRef({ text, attachments, foldedPastes, selectedParts });
  draftRef.current = { text, attachments, foldedPastes, selectedParts };
  // Borrowed attachments pin their original upload (#1877), renewed whenever
  // the draft holding them loads or changes. Removing one or clearing the
  // draft only drops the reference; the pin lease expiring is what lets
  // reclaim collect a file nothing else uses. The set counts as pinned only
  // once the machine answers, and the effect reruns when a machine
  // reconnects or the paired computer returns, so a pin that failed while
  // the machine was away lands then instead of never.
  const pinnedBorrowed = useRef(new BorrowedPins());
  const machineView = useMachineView();
  const connectionStatus = useAppValue((state) => state.status);
  useEffect(() => {
    const ids = attachments
      .filter((entry) => entry.borrowed && entry.part.type === "attachment")
      .map((entry) => (entry.part as { asset_id: string }).asset_id)
      .sort();
    const key = ids.length ? `${resolvedOwnerMachine(uploadOwner) ?? ""}:${ids.join(",")}` : "";
    if (!key) return;
    void pinnedBorrowed.current.ensure(key, () => pinBorrowedAssets(ids, uploadOwner));
    // uploadOwner is rebuilt each render; the borrowed set, its owner, and
    // the reconnect signals are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachments, machineView, connectionStatus, uploadOwner.machineId, uploadOwner.threadId]);
  // The prompt stash (#40): entries from the composer menu, restored into
  // this composer. A restored attachment whose upload expired (or could not
  // move machines) is flagged by asset id until it is re-attached or removed.
  const stashEntries = usePromptStash();
  const [stashOpen, setStashOpen] = useState(false);
  const [stashBusy, setStashBusy] = useState(false);
  const [staleAssets, setStaleAssets] = useState<ReadonlySet<string>>(new Set());
  const [skillCatalog, setSkillCatalog] = useState<SkillInfo[]>([]);
  const tokenSources = useMemo(
    () => inlineTokenSources(selectedParts),
    [selectedParts],
  );
  const palForThread = usePalForThread(thread?.id);
  const palsState = usePals();
  const palMentionsSupported =
    !!thread && !chatOnly && !palForThread && supportsThreadPalMentions(thread.id);
  const activeConsultations = useMemo(() => activePalConsultations(blocks), [blocks]);
  const [palStopping, setPalStopping] = useState(false);
  const draftPalChips = useMemo(
    () => (palMentionsSupported ? activePalMentionChips(text, tokenSources.mentionRefs) : []),
    [palMentionsSupported, text, tokenSources.mentionRefs],
  );
  const restoredPalDraftFor = useRef<string | null>(null);
  useEffect(() => {
    if (!thread?.id || !palMentionsSupported) return;
    if (restoredPalDraftFor.current === thread.id) return;
    restoredPalDraftFor.current = thread.id;
    if (draftRef.current.text.trim() || draftRef.current.selectedParts.length || prompt) return;
    const saved = loadPalDraft(thread.id);
    if (!saved) return;
    setText(saved.text);
    setSelectedParts(saved.parts);
    moveCaret(saved.text.length);
  }, [thread?.id, palMentionsSupported, prompt, moveCaret]);
  useEffect(() => {
    if (!thread?.id || !palMentionsSupported) return;
    if (restoredPalDraftFor.current !== thread.id) return;
    savePalDraft(thread.id, text, tokenSources.mentionRefs);
  }, [thread?.id, palMentionsSupported, text, tokenSources.mentionRefs]);
  useEffect(() => {
    if (activeConsultations.length === 0 && palStopping) setPalStopping(false);
  }, [activeConsultations.length, palStopping]);
  // Every draft attachment the `@` menu can list and the text can mention,
  // in send order: the composer's own first, then the pre-upload queue. A
  // file still uploading already has its label, so `@image1` highlights
  // before the upload lands and resolves to the real part on send.
  const draftMentions = useMemo<AttachmentMention[]>(
    () => [
      ...attachments.flatMap((entry) =>
        entry.label && entry.part.type === "attachment"
          ? [{ label: entry.label, name: entry.part.name, mediaType: entry.part.media_type }]
          : [],
      ),
      ...uploads.map((entry) => ({
        label: entry.meta.label,
        name: entry.meta.name,
        mediaType: attachmentMediaType(entry.meta.name, entry.result?.media_type ?? entry.meta.mimeType),
      })),
    ],
    [attachments, uploads],
  );
  const draftAttachmentRefs = useMemo(
    () =>
      attachmentReferences([
        ...attachments,
        ...uploads.map((entry) => ({
          label: entry.meta.label,
          part:
            entry.result ??
            ({
              type: "attachment",
              asset_id: entry.id,
              name: entry.meta.name,
              media_type: attachmentMediaType(entry.meta.name, entry.meta.mimeType),
              size: entry.meta.size ?? 0,
            } as ContentPart),
        })),
      ]),
    [attachments, uploads],
  );
  // The per-message attachment budget, shown beside the chips and enforced
  // when files are added (the shared numbers the desktop composer uses).
  const budget = useMemo(
    () =>
      draftBudgetUsage(
        attachments.map((entry) => entry.part),
        uploads.map((entry) => ({ size: entry.result?.size ?? entry.meta.size })),
      ),
    [attachments, uploads],
  );
  const segments = useMemo(
    () =>
      structuredSegments(
        text,
        tokenSources.mentions,
        [...skillCatalog, ...tokenSources.skills],
        tokenSources.threads,
        draftAttachmentRefs,
        tokenSources.mentionRefs,
        tokenSources.pulls,
      ),
    [text, tokenSources, skillCatalog, draftAttachmentRefs],
  );
  const inputScrollY = useSharedValue(0);
  const highlightMotion = useAnimatedStyle(() => ({
    transform: [{ translateY: -inputScrollY.get() }],
  }));
  const androidHighlight =
    Platform.OS === "android" &&
    segments.some((segment) => segment.kind === "token");
  // The measured advance of each token marker in the composer font. On
  // Android the glyph box takes exactly the marker's width, so the painted
  // label and everything after it land where the native caret expects.
  const [markerWidths, setMarkerWidths] = useState<Record<string, number>>(
    {},
  );
  // Android keeps a native editor; styling uses a separate paint layer.
  // Paint its inline styling in a scroll-synchronized, noninteractive layer.
  // Tokens read as a glyph plus accent text, never a tinted block. Inside
  // the iOS text field the marker stays editable text, so tokens there are
  // accent text only; the Android paint layer swaps the marker for the
  // glyph and keeps the rest of the token literal, quotes included, so the
  // painted width matches the edited text character for character.
  const highlightedText = (
    <Text
      key={`${fontScale}:${textScale}`}
      maxFontSizeMultiplier={maxScale("body")}
      style={[type.body, { letterSpacing: 0 }, majorityDirection(text) === "rtl" ? { writingDirection: "rtl" as const, textAlign: "right" as const } : null]}
    >
      {segments.map((segment, index) => {
        if (segment.kind !== "token")
          return (
            <Text key={index} style={{ color: colors.ink }}>
              {segment.text}
            </Text>
          );
        const kind = partTokenKind(segment.part);
        if (Platform.OS !== "android" || !kind)
          return (
            <Text
              key={index}
              style={{ color: colors.accent, fontWeight: "500" }}
            >
              {segment.text}
            </Text>
          );
        const marker = segment.text[0]!;
        const boxWidth = markerWidths[marker];
        return (
          <Fragment key={index}>
            {boxWidth ? (
              <TokenGlyph kind={kind} boxWidth={boxWidth} />
            ) : (
              <Text style={{ color: colors.accent }}>{marker}</Text>
            )}
            <Text style={{ color: colors.accent }}>
              {segment.text.slice(1)}
            </Text>
          </Fragment>
        );
      })}
    </Text>
  );
  const replaceTrigger = useRef(false);
  const [error, setError] = useState<ErrorValue>("");
  const contextParts = useContextParts(thread?.id ?? "new");
  useEffect(() => {
    if (!contextParts.length) return;
    // Seeded attachments count against the same budget as picked files:
    // what fits joins the draft, the rest is refused by name.
    const admission = admitSeededParts(
      budget,
      contextParts.filter((part) => !isInlinePart(part)),
    );
    if (admission.refused.length)
      setError(
        admission.refused
          .map((refused) => `${refused.name}: ${refused.reason}`)
          .join("\n"),
      );
    setAttachments((prev) =>
      appendDraftAttachments(
        prev,
        admission.accepted,
        uploads.map((entry) => entry.meta.label),
      ),
    );
    const inline = contextParts.filter(isInlinePart);
    setSelectedParts((prev) => [
      ...prev,
      ...inline.filter((part) => partToken(part) !== null),
    ]);
    let next = { text, caret: selection.end };
    for (const [index, part] of inline.entries()) {
      next = insertComposerPart(
        next.text,
        index === 0 ? selection : { start: next.caret, end: next.caret },
        part,
        index === 0 && replaceTrigger.current,
      );
    }
    if (inline.length) {
      setFoldedPastes((prev) => adjustFoldedPastes(prev, text, next.text));
      setText(next.text);
      moveCaret(next.caret);
      if (inline.some((part) => part.type === "mention" && parseKokoMention(part.path)?.kind === "pal")) {
        onReveal?.();
        input.current?.focus();
      }
    }
    replaceTrigger.current = false;
    clearContext(thread?.id ?? "new");
  }, [contextParts, thread?.id, text, selection, moveCaret]);
  const [busy, setBusy] = useState(false);
  const [promptMode, setPromptMode] = useState<"queue" | "steer">("queue");
  const input = useRef<TextInput>(null);
  useEffect(() => {
    if (focusOnOpen && !disabled) input.current?.focus();
  }, [focusOnOpen, disabled]);
  // Text seeded from outside the composer (a file quote, a shared prompt
  // link) lands above whatever is drafted, unsent, and takes the keyboard.
  // A seed at the large-paste threshold folds into the same chip a paste
  // makes (#41), with the same notice and inline undo, instead of landing
  // as a wall of inline text.
  const seed = useComposerSeed(thread?.id ?? "new");
  useEffect(() => {
    if (!seed) return;
    onReveal?.();
    clearComposerSeed(thread?.id ?? "new");
    const folded = foldableSeed(seed);
    if (folded) {
      const held = draftRef.current;
      const paste: FoldedPaste = {
        id: randomUUID(),
        name: pastedTextName([
          ...held.attachments.flatMap((entry) =>
            entry.part.type === "attachment" ? [entry.part.name] : [],
          ),
          ...uploads.map((entry) => entry.meta.name),
          ...held.foldedPastes.map((entry) => entry.name),
        ]),
        text: folded.text,
        bytes: folded.bytes,
        lines: folded.lines,
        at: 0,
      };
      const separator = held.text.trim() ? 2 : 0;
      setFoldedPastes((prev) => [
        paste,
        ...prev.map((entry) => ({ ...entry, at: entry.at + separator })),
      ]);
      setPasteNoticeId(paste.id);
      setText((current) => (current.trim() ? `\n\n${current}` : ""));
    } else {
      // The seed lands above the draft, so folded pastes shift down with it.
      setFoldedPastes((prev) => prev.map((paste) => ({ ...paste, at: paste.at + seed.length + 2 })));
      setText((current) => (current.trim() ? `${seed}\n\n${current}` : `${seed}\n\n`));
    }
    input.current?.focus();
  }, [seed, thread?.id, uploads]);
  // Citation chips from long-pressed messages (#39): held in the draft
  // store, so they survive this composer remounting, and persisted on the
  // device, so they survive the app restarting; the restore is synchronous
  // at import, before this composer seeds anything, and restored chips are
  // already counted below, so they never steal the keyboard on launch. A
  // fresh chip takes the keyboard like the seeded text used to.
  ensureQuoteChipsPersistence();
  const quoteKey = thread?.id ?? "new";
  const quoteChips = useSyncExternalStore(
    subscribeQuoteChips,
    () => quoteChipsFor(quoteKey),
    () => quoteChipsFor(quoteKey),
  );
  const [editingQuote, setEditingQuote] = useState<string | null>(null);
  // Whether each chip's source thread still exists, for its jump back. The
  // thread list may lag or page settled threads out; the model keeps the
  // jump in both unknowns and only drops it for a source proven gone.
  const listedThreads = useAppValue(selectThreads);
  const listsReady = useAppValue((state) => state.ready);
  const omittedByProject = useAppValue((state) => state.omitted);
  const listedThreadIds = useMemo(
    () => new Set(listedThreads.map((listed) => listed.id)),
    [listedThreads],
  );
  const heldQuotes = useRef(quoteChips.length);
  useEffect(() => {
    if (quoteChips.length > heldQuotes.current) {
      onReveal?.();
      input.current?.focus();
    }
    heldQuotes.current = quoteChips.length;
  }, [quoteChips.length]);
  // A thread that finished moving to another machine continues under a new
  // id there; the unsent draft follows. Quote chips and staged uploads
  // carry from their stores (`state/movedDraft.ts`), watched from here like
  // the quote chip restore. This composer's own snapshot carries below, and
  // the continued thread's composer merges what arrives beside its draft.
  ensureMovedDraftCarry();
  const moveTarget = draftCarryTarget(thread);
  useEffect(() => {
    if (!thread || !moveTarget) return;
    const snapshot = draftRef.current;
    if (
      !snapshot.text.trim() &&
      !snapshot.attachments.length &&
      !snapshot.foldedPastes.length &&
      !snapshot.selectedParts.length
    )
      return;
    carryMovedDraft(moveTarget.threadId, moveTarget.operationId, {
      fromThreadId: thread.id,
      text: snapshot.text,
      attachments: snapshot.attachments,
      foldedPastes: snapshot.foldedPastes,
      selectedParts: snapshot.selectedParts,
      staleAttachments: [],
    });
  }, [thread?.id, moveTarget?.threadId, moveTarget?.operationId]);
  const movedDraftWaiting = useSyncExternalStore(
    subscribeMovedDrafts,
    () => (thread ? hasMovedDraft(thread.id) : false),
    () => false,
  );
  useEffect(() => {
    if (!thread || !movedDraftWaiting) return;
    const carried = takeMovedDraft(thread.id);
    if (!carried) return;
    const merged = mergeMovedDraft(draftRef.current, carried);
    setText(merged.text);
    setAttachments(merged.attachments);
    setFoldedPastes(merged.foldedPastes);
    setSelectedParts(merged.selectedParts);
    const stale = new Set<string>();
    for (const entry of carried.staleAttachments)
      if (entry.part.type === "attachment") stale.add(entry.part.asset_id);
    if (stale.size) {
      setAttachments((current) => [
        ...current,
        ...carried.staleAttachments.filter((entry) => {
          const part = entry.part;
          return (
            part.type !== "attachment" ||
            !current.some(
              (held) => held.part.type === "attachment" && held.part.asset_id === part.asset_id,
            )
          );
        }),
      ]);
      setStaleAssets((current) => new Set([...current, ...stale]));
    }
    // Held attachments uploaded on the machine the thread left: move their
    // bytes to this thread's machine, or flag each by name for re-attach.
    void (async () => {
      const from = { threadId: carried.fromThreadId };
      const action = stashAttachmentAction(
        resolvedOwnerMachine(from),
        resolvedOwnerMachine(uploadOwner),
      );
      const movedParts = new Map<string, ContentPart>();
      const failed: string[] = [];
      for (const entry of carried.attachments) {
        if (entry.part.type !== "attachment") continue;
        if (action === "transfer") {
          const result = await transferAsset(entry.part, from, uploadOwner);
          if (result)
            movedParts.set(entry.part.asset_id, {
              type: "attachment",
              asset_id: result.id,
              name: result.name,
              media_type: result.media_type,
              size: result.size,
            });
          else failed.push(entry.part.name);
        } else if (!(await assetExists(entry.part.asset_id, uploadOwner))) {
          failed.push(entry.part.name);
        }
      }
      if (movedParts.size)
        setAttachments((current) =>
          current.map((entry) =>
            entry.part.type === "attachment" && movedParts.has(entry.part.asset_id)
              ? { ...entry, part: movedParts.get(entry.part.asset_id)! }
              : entry,
          ),
        );
      const staleNames = [
        ...carried.staleAttachments.flatMap((entry) =>
          entry.part.type === "attachment" ? [entry.part.name] : [],
        ),
        ...failed,
      ];
      if (failed.length) {
        const failedIds = new Set(
          carried.attachments.flatMap((entry) =>
            entry.part.type === "attachment" && failed.includes(entry.part.name)
              ? [entry.part.asset_id]
              : [],
          ),
        );
        setStaleAssets((current) => new Set([...current, ...failedIds]));
      }
      if (staleNames.length)
        setError(
          staleNames.length === 1
            ? `${staleNames[0]} could not move with the chat. Tap it to re-attach it, or long-press to remove it before sending.`
            : `${staleNames.join(", ")} could not move with the chat. Tap each one to re-attach it, or long-press to remove it before sending.`,
        );
    })();
  }, [thread?.id, movedDraftWaiting]);

  const lastPrompt = useRef("");
  useEffect(() => {
    if (!prompt) lastPrompt.current = "";
    if (prompt && prompt !== lastPrompt.current) {
      lastPrompt.current = prompt;
      // An edited failed message comes back without overwriting what was typed meanwhile:
      // it appends after the draft, the way the desktop restore does, so folded
      // pastes anchored in that draft stay put. When it replaces the draft
      // whole instead, its folded pastes go with the draft they anchored in.
      const next = !text.trim() ? prompt : text.includes(prompt) ? text : [text, prompt].join("\n\n");
      if (next === prompt) {
        setFoldedPastes([]);
        setPasteNoticeId(null);
      }
      setText(next);
      input.current?.focus();
    }
  }, [prompt]);
  useEffect(() => {
    onDraftChange?.({ text, attachments, foldedPastes, selectedParts });
  }, [text, attachments, foldedPastes, selectedParts]);
  const lastRestore = useRef<string[] | undefined>(undefined);
  useEffect(() => {
    if (!restoreLines?.length || restoreLines === lastRestore.current) return;
    lastRestore.current = restoreLines;
    setText((current) => mergeRestoreText(current, restoreLines));
    input.current?.focus();
    onRestoreConsumed?.();
  }, [restoreLines]);
  const lastPromptAttachments = useRef<ContentPart[] | undefined>(undefined);
  useEffect(() => {
    if (promptAttachments?.length && promptAttachments !== lastPromptAttachments.current) {
      lastPromptAttachments.current = promptAttachments;
      // The edited message's attachments join the draft beside the ones
      // already there, like its text appends after the current draft.
      setAttachments((previous) =>
        mergeRestoredDraftAttachments(
          previous,
          promptAttachments.filter((part) => !isInlinePart(part)),
          prompt || text,
          uploads.map((entry) => entry.meta.label),
        ),
      );
      // Inline references come back as chips, so an edited message keeps them.
      setSelectedParts((previous) => [
        ...previous,
        ...promptAttachments.filter((part) => isInlinePart(part) && partToken(part) !== null && !previous.some((p) => sameReference(p, part))),
      ]);
    }
  }, [promptAttachments]);
  const running =
    thread?.status === "running" || thread?.status === "awaiting-approval";
  // `/fork`: fork from the last reply, with the same environment choice as
  // the desktop. A last reply that cannot be forked shows why and keeps the
  // draft exactly as typed; it never falls back to an older reply.
  function forkFromLastReply(consume: () => void) {
    if (!thread) return;
    const check = lastReplyFork(blocks, { subagent: !!thread.subagent });
    if ("reason" in check) {
      setError(`Can't fork from the last reply. ${check.reason}`);
      return;
    }
    consume();
    const project = projects.find((p) => p.id === thread.project_id);
    const group = project?.kind === "group" || (thread.members?.length ?? 0) > 0;
    const worktreeBlocked = !project?.is_git && !group;
    const fork = (environment: "worktree" | "local") =>
      void rpc("threads.fork", {
        thread_id: thread.id,
        turn_id: check.turnId,
        environment,
        side_chat: false,
        operation_id: randomUUID(),
      })
        .then((result) =>
          router.push({ pathname: "/thread/[id]", params: { id: result.thread.id } }),
        )
        .catch((e) =>
          setError(problemFor(e, "fork this thread", { params: { thread_id: thread.id } })),
        );
    Alert.alert(
      "Fork from here",
      worktreeBlocked
        ? "Starts a new thread with this conversation through the last reply. This project isn't a git repository, so the fork runs in the same folder; both threads write the same files, so edits can collide."
        : "Starts a new thread with this conversation through the last reply. A new worktree starts from that reply's files on its own branch; the same folder shares this thread's files, so edits can collide.",
      [
        { text: "Cancel", style: "cancel" },
        ...(worktreeBlocked
          ? []
          : [{ text: "New worktree", onPress: () => fork("worktree") }]),
        { text: "Same folder", onPress: () => fork("local") },
      ],
    );
  }
  const steering = running && !!onSteer && promptMode === "steer";
  async function send() {
    if (stashBusy) return;
    // A pasted file still staging joins this send, not the next draft:
    // wait for it, then adopt its upload with the rest.
    if (pastePending.current) await pastePending.current.catch(() => {});
    const queuedUploads = attachmentQueue(queueKey).entries();
    if (thread && text.trim() === "/fork" && !attachments.length && !quoteChips.length) {
      forkFromLastReply(() => setText(""));
      return;
    }
    if (
      attachments.some(
        (entry) => entry.part.type === "attachment" && staleAssets.has(entry.part.asset_id),
      )
    ) {
      setError("Re-attach or remove the expired attachment first.");
      return;
    }
    if (
      sendLock.current ||
      disabled ||
      busy ||
      (!text.trim() &&
        !attachments.length &&
        !queuedUploads.length &&
        !quoteChips.length &&
        !foldedPastes.length)
    )
      return;
    sendLock.current = true;
    setBusy(true);
    setDeparted(false);
    setError("");
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const sentText = text;
    // Chips leave the draft with the send and come back whole if it fails,
    // comments included; queued and offline sends carry them serialized in
    // the message parts below, ahead of the user's own words.
    const sentQuotes = takeQuoteChips(quoteKey);
    setEditingQuote(null);
    const quoteText = serializeQuoteChips(sentQuotes);
    const quoteParts: ContentPart[] = quoteText ? [{ type: "text", text: quoteText }] : [];
    const sentPastes = foldedPastes;
    const sentNoticeId = pasteNoticeId;
    const baseAttachments = attachments;
    const sentSelectedParts = selectedParts;
    const sentSnapshot = {
      text: sentText,
      attachments: baseAttachments,
      foldedPastes: sentPastes,
      selectedParts: sentSelectedParts,
    };
    const pasteId = (paste: FoldedPaste) => paste.id;
    // Clear exactly what was sent. Anything drafted while the send waited
    // on its upload (or on the send itself) is a newer draft and stays.
    const clearSentDraft = () => {
      setText((current) => clearSentText(current, sentText));
      setAttachments((current) => withoutSentItems(current, baseAttachments));
      setFoldedPastes((current) => withoutSentItems(current, sentPastes, pasteId));
      setPasteNoticeId((current) => (current === sentNoticeId ? null : current));
      setSelectedParts((current) => withoutSentItems(current, sentSelectedParts));
    };
    // Success only: a failed send restores its attachments, previews included.
    const forgetSentAssets = () => {
      const sentAssetIds = new Set(
        baseAttachments.flatMap((entry) =>
          entry.part.type === "attachment" ? [entry.part.asset_id] : [],
        ),
      );
      if (!sentAssetIds.size) return;
      setStaleAssets((current) => {
        const next = new Set([...current].filter((id) => !sentAssetIds.has(id)));
        return next.size === current.size ? current : next;
      });
      for (const id of sentAssetIds) attachmentUris.current.delete(id);
    };
    const sentUploadIds = queuedUploads.map((entry) => entry.id);
    // Send adopts the in-flight pre-uploads instead of restarting them; a
    // failed file keeps the message here and retries alone from its chip.
    let adoptedParts: ContentPart[];
    try {
      adoptedParts = await attachmentQueue(queueKey).adopt(sentUploadIds);
    } catch (e) {
      restoreQuoteChips(quoteKey, sentQuotes);
      sendLock.current = false;
      setBusy(false);
      if (e instanceof UploadFailedError) {
        const name = queuedUploads.find((entry) => entry.id === e.entryId)?.meta.name;
        setError(
          name
            ? `${name} couldn't attach. Tap it to try again, then send.`
            : "A file couldn't attach. Tap it to try again, then send.",
        );
      }
      return;
    }
    // Mentioned attachments ride after their first `@image1`; unmentioned
    // ones keep the head of the message, in draft order (#244).
    const sentDraft: DraftAttachment[] = [
      ...baseAttachments,
      ...adoptedParts.map((part, index) => ({
        part,
        label: queuedUploads[index]?.meta.label,
      })),
    ];
    const sentRefs = attachmentReferences(sentDraft);
    // Folded pastes ride through the token builder as sentinels at their
    // anchors and expand into pasted text parts, so a paste sends as text
    // content where it was pasted and its own tokens stay literal (#41).
    // Quote chips serialize ahead of the user's own words.
    const buildMessage = (skillItems: SkillInfo[]): UserMessage => ({
      parts: [...quoteParts, ...assembleMessageParts(
        sentDraft,
        expandFoldedPastes(
          convertTypedSlashSkills(
            buildStructuredTextParts(
              draftWithPasteSentinels(sentText, sentPastes),
              tokenSources.mentions,
              [...skillItems, ...tokenSources.skills],
              tokenSources.threads,
              sentRefs,
              tokenSources.mentionRefs,
              tokenSources.pulls,
            ),
            skillItems,
          ),
          sentPastes,
        ),
        sentText,
        sentRefs,
      )],
    });
    const visualMessage = buildMessage(skillCatalog);
    // `$skill`, `@mention` and a typed `/skill` all need the computer's skill list.
    const structured = /(?:^|\s)[$@/#]/.test(sentText) || selectedParts.length > 0;
    let outgoingId: number | undefined;
    try {
      const sources: Record<string, SendSource> = {};
      if (!reduced && !structured) {
        await Promise.all([
          measureSendView(inputBounds.current).then((rect) => {
            if (rect && sentText.trim())
              sources.text = {
                rect: {
                  x: rect.x + 9,
                  y: rect.y + 8,
                  width: rect.width - 18,
                  height: Math.max(
                    22,
                    Math.min(rect.height - 16, inputContentHeight.current),
                  ),
                },
              };
          }),
          ...visualMessage.parts.map(async (part, index) => {
            if (part.type === "text") return;
            const key = sendPartKey(part, index);
            // A pre-uploaded file's chip is registered by its upload id.
            const upload =
              part.type === "attachment"
                ? uploads.find((entry) => entry.result?.asset_id === part.asset_id)
                : undefined;
            const rect = await measureSendView(
              attachmentViews.current.get(key) ??
                (upload ? attachmentViews.current.get(`upload:${upload.id}`) : undefined) ??
                null,
            );
            if (rect)
              sources[key] = {
                rect,
                uri:
                  part.type === "attachment"
                    ? attachmentUris.current.get(part.asset_id)
                    : undefined,
              };
          }),
        ]);
      }
      if (!running) {
        outgoingId = sendTransition.begin(
          thread?.id,
          thread?.last_seq ?? 0,
          visualMessage,
          sources,
        );
        // Snapshot first, then clear exactly that snapshot. The overlay
        // owns the outgoing content while the destination mounts and the
        // keyboard begins closing. A newer draft typed while the upload
        // waited stays in the composer instead of departing with the send:
        // its chips stay visible and it stays editable.
        const newerDraft =
          hasNewerDraft(draftRef.current, sentSnapshot, pasteId) ||
          quoteChipsFor(quoteKey).length > 0;
        if (!newerDraft) setDeparted(true);
        clearSentDraft();
        // The flight dismisses the keyboard when its destination is ready,
        // so detachment and keyboard movement begin together.
        // New threads already transition into the chat as the keyboard closes.
        if (thread && !reduced && !newerDraft)
          recoil.set(
            withSequence(
              withSpring(0.995, { duration: 85, dampingRatio: 1 }),
              withSpring(1, { duration: 200, dampingRatio: 0.95 }),
            ),
          );
      }
      const skillItems = structured
        ? (
            await rpc("skills.list", {
              project_id: thread?.project_id ?? draft.projectId,
              provider: thread?.provider.kind ?? draft.provider,
              instance: thread?.provider.instance ?? draft.instance,
              skills_only: !sentText.includes("@"),
            })
          ).skills
        : [];
      const message = buildMessage(skillItems);
      const directPalSend =
        !!thread &&
        shouldDirectSendWithPals({
          chatOnly,
          supported: palMentionsSupported,
          parts: message.parts,
        });
      let receipt: SendReceipt | void;
      if (directPalSend && thread) {
        const palMentions = extractPalMentions(message.parts);
        recordRecentPalMentions(palMentions.map((mention) => mention.pal_id));
        const replyTo = takePendingReplyConsultation(thread.id);
        const sent = await sendWithPending(thread.id, message, undefined, {
          pal_mentions: palMentions,
          ...(replyTo ? { reply_to_consultation_id: replyTo } : {}),
        });
        receipt = sent ? { threadId: thread.id, messageId: sent.message_id } : undefined;
      } else {
        receipt = await (steering ? onSteer! : onSend)(message);
      }
      if (thread?.id) clearPalDraft(thread.id);
      // Learn only from the reader's own text, never serialized quotes or attachment data.
      if (receipt && sentText.trim()) recordReplyStyleText(sentText);
      if (outgoingId !== undefined) {
        if (receipt) sendTransition.confirm(outgoingId, receipt, message);
        else sendTransition.cancel(outgoingId);
      } else {
        if (receipt) sendTransition.start(receipt, message, sources);
        clearSentDraft();
      }
      forgetSentAssets();
      attachmentQueue(queueKey).forgetDone(sentUploadIds);
      lastPrompt.current = "";
      onPromptConsumed?.();
    } catch (e) {
      restoreQuoteChips(quoteKey, sentQuotes);
      if (outgoingId !== undefined) {
        sendTransition.cancel(outgoingId);
        // The sent draft comes back beside anything drafted meanwhile,
        // never over it.
        const restore = failedSendTextRestore(draftRef.current.text, sentText);
        setText(restore.text);
        setAttachments((current) => mergedAfterFailedSend(current, baseAttachments));
        setFoldedPastes((current) =>
          mergedAfterFailedSend(
            current,
            sentPastes.map((paste) => ({ ...paste, at: paste.at + restore.sentPasteShift })),
            pasteId,
          ),
        );
        setSelectedParts((current) => mergedAfterFailedSend(current, sentSelectedParts));
        setPasteNoticeId((current) => current ?? sentNoticeId);
        moveCaret(restore.text.length);
      }
      setError(problemFor(e, { action: "send your message", note: "Your message is still here." }, { params: thread ? { thread_id: thread.id } : { project_id: draft.projectId } }));
    } finally {
      sendLock.current = false;
      setDeparted(false);
      setBusy(false);
    }
  }
  async function attach(photos = false) {
    try {
      const picked = photos
        ? await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ["images"],
            allowsMultipleSelection: true,
            quality: 1,
          })
        : await DocumentPicker.getDocumentAsync({
            multiple: true,
            copyToCacheDirectory: true,
          });
      if (picked.canceled) return;
      setError("");
      // The budget is checked before anything stages: files that fit are
      // added, the rest are refused by name with the reason.
      const named = picked.assets.map((asset) => ({
        asset,
        name:
          "name" in asset
            ? asset.name
            : (asset.fileName ?? `Photo-${Date.now()}.jpg`),
        size:
          "size" in asset
            ? asset.size
            : "fileSize" in asset
              ? asset.fileSize
              : undefined,
      }));
      const admission = admitFiles(budget, named);
      const accepted = new Set(admission.accepted);
      if (admission.refused.length)
        setError(
          admission.refused
            .map((refused) => `${refused.name}: ${refused.reason}`)
            .join("\n"),
        );
      // Each file stages and pre-uploads on its own (bounded in the queue);
      // one bad file does not stop the rest, and a failed upload retries
      // alone from its chip.
      for (const { asset, name, size } of named.filter((entry) =>
        accepted.has(entry),
      )) {
        try {
          await stageAttachment(
            queueKey,
            {
              uri: asset.uri,
              name,
              mimeType: asset.mimeType,
              size,
            },
            uploadOwner,
            attachments.flatMap((entry) => (entry.label ? [entry.label] : [])),
          );
        } catch (e) {
          setError(problemFor(e, "attach that file", { params: thread ? { thread_id: thread.id } : { project_id: draft.projectId } }));
        }
      }
    } catch (e) {
      setError(problemFor(e, "attach that file", { params: thread ? { thread_id: thread.id } : { project_id: draft.projectId } }));
    }
  }
  // A file copied in another app and pasted here (#1595) attaches like a
  // picked file: the same budget, the same staging queue send adopts, the
  // same readable refusal. The native watch copies it to a temporary file
  // first; that copy is deleted once it has staged or been refused.
  const pastePending = useRef<Promise<void> | null>(null);
  const releasePasteClaim = useRef<(() => void) | null>(null);
  const attachPasted = async (event: FilePasteEvent) => {
    const errors = event.error ? [event.error] : [];
    if (event.files.length) {
      const admission = admitFiles(budget, event.files);
      const accepted = new Set(admission.accepted);
      for (const refused of admission.refused)
        errors.push(`${refused.name}: ${refused.reason}`);
      for (const file of event.files) {
        try {
          if (accepted.has(file))
            await stageAttachment(
              queueKey,
              { uri: file.uri, name: file.name, mimeType: file.mimeType, size: file.size },
              uploadOwner,
              attachments.flatMap((entry) => (entry.label ? [entry.label] : [])),
            );
        } catch (e) {
          errors.push(
            problemText(
              problemFor(e, "attach that file", {
                params: thread ? { thread_id: thread.id } : { project_id: draft.projectId },
              }),
            ),
          );
        } finally {
          try {
            const temporary = new File(file.uri);
            if (temporary.exists) temporary.delete();
          } catch {
            // The caches folder is swept by the system.
          }
        }
      }
    }
    if (errors.length) setError(errors.join("\n"));
    else if (event.files.length) setError("");
  };
  const attachPastedRef = useRef(attachPasted);
  attachPastedRef.current = attachPasted;
  useEffect(
    () => () => {
      releasePasteClaim.current?.();
      releaseFilePasteFocus();
    },
    [],
  );
  const draftEmpty =
    !text.trim() &&
    !attachments.length &&
    !uploads.length &&
    !selectedParts.length &&
    !quoteChips.length &&
    !foldedPastes.length;
  /** Copy a shareable prompt link for the draft text (#45). It only prefills a draft, never sends. */
  function copyPromptLink() {
    let prompt = text;
    for (const paste of [...foldedPastes].sort((a, b) => b.at - a.at)) prompt = withPasteInline(prompt, paste).text;
    if (!prompt.trim()) { showToast("Write a prompt first"); return; }
    void Clipboard.setStringAsync(promptLinkHref({ text: prompt })).then(() => {
      const notes = [
        ...(prompt.length > PROMPT_LINK_MAX ? ["the prompt was cut to fit the link"] : []),
        ...(attachments.length || quoteChips.length ? ["attachments and quotes are not in the link"] : []),
      ];
      showToast(notes.length ? `Prompt link copied, ${notes.join(", ")}` : "Prompt link copied");
    }).catch(() => showToast("Could not copy the prompt link"));
  }
  /**
   * Stash the current draft and clear the composer (#40). Attachments ride
   * as their uploaded parts with their labels, folded large pastes (#41)
   * ride anchored in the text, quote chips ride with their comments,
   * mention chips as the parts
   * the text's tokens stand for, and the entry names the machine the
   * uploads live on. A file still uploading refuses the stash rather than
   * being left behind; a full stash refuses instead of dropping the oldest.
   */
  function stashCurrent(): boolean {
    if (busy || stashBusy) return false;
    if (draftEmpty) {
      showToast("Nothing to stash yet");
      return false;
    }
    if (uploads.some((entry) => entry.state !== "done" || !entry.result)) {
      setError("Wait for attachments to finish uploading, then stash.");
      return false;
    }
    const machineId = resolvedOwnerMachine(uploadOwner);
    const entry: PromptStashEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      text,
      attachments: [
        ...attachments,
        ...uploads.map((upload) => ({ part: upload.result!, label: upload.meta.label })),
      ],
      selectedParts,
      ...(foldedPastes.length ? { foldedPastes } : {}),
      ...(quoteChips.length ? { quoteChips } : {}),
      owner: uploadOwner,
      ...(machineId ? { machineId } : {}),
      ...(thread ? { threadId: thread.id } : {}),
    };
    if (!addPromptStash(entry)) {
      setError(
        stashEntries.length >= PROMPT_STASH_LIMIT
          ? `The stash is full (${PROMPT_STASH_LIMIT} prompts). Restore or delete one, then stash again.`
          : "That prompt could not be stashed on this phone. Your draft is still here.",
      );
      return false;
    }
    attachmentQueue(queueKey).forgetDone(uploads.map((upload) => upload.id));
    // The chips ride the stash entry; clearing them here deletes the
    // draft's persisted copy, so they cannot resurrect on the next launch.
    clearQuoteChips(quoteKey);
    setEditingQuote(null);
    setText("");
    setAttachments([]);
    setSelectedParts([]);
    setFoldedPastes([]);
    setPasteNoticeId(null);
    setStaleAssets(new Set());
    setError("");
    moveCaret(0);
    showToast("Prompt stashed");
    input.current?.focus();
    return true;
  }
  /**
   * Restore a stash entry (it leaves the stash). A draft in the way is
   * stashed first, so nothing is lost. Attachments are verified on the
   * machine this composer sends to, or transferred there when the entry
   * was stashed against another machine; one that cannot be found or moved
   * is flagged expired for re-attach instead of sending without it.
   */
  async function restoreStash(entry: PromptStashEntry) {
    if (busy || stashBusy) return;
    if (!draftEmpty && !stashCurrent()) return;
    if (!removePromptStash(entry.id)) {
      setError("That stashed prompt could not be restored. It is still in the stash.");
      return;
    }
    setStashOpen(false);
    setStashBusy(true);
    setError("");
    if (entry.quoteChips?.length) restoreQuoteChips(quoteKey, entry.quoteChips);
    setText(entry.text);
    setSelectedParts(entry.selectedParts);
    setFoldedPastes(entry.foldedPastes ?? []);
    setPasteNoticeId(null);
    setAttachments(entry.attachments);
    setStaleAssets(new Set());
    moveCaret(entry.text.length);
    input.current?.focus();
    try {
      const action = stashAttachmentAction(entry.machineId, resolvedOwnerMachine(uploadOwner));
      const from: RequestOwner = entry.machineId ? { machineId: entry.machineId } : entry.owner;
      const stale = new Set<string>();
      const moved = new Map<string, ContentPart>();
      for (const held of entry.attachments) {
        if (held.part.type !== "attachment") continue;
        if (action === "transfer") {
          const result = await transferAsset(held.part, from, uploadOwner);
          if (result)
            moved.set(held.part.asset_id, {
              type: "attachment",
              asset_id: result.id,
              name: result.name,
              media_type: result.media_type,
              size: result.size,
            });
          else stale.add(held.part.asset_id);
        } else if (!(await assetExists(held.part.asset_id, uploadOwner))) {
          stale.add(held.part.asset_id);
        }
      }
      if (moved.size)
        setAttachments((current) =>
          current.map((held) =>
            held.part.type === "attachment" && moved.has(held.part.asset_id)
              ? { ...held, part: moved.get(held.part.asset_id)! }
              : held,
          ),
        );
      setStaleAssets(stale);
      if (stale.size)
        setError(
          stale.size === 1
            ? "An attachment's upload has expired. Tap it to re-attach it, or long-press to remove it before sending."
            : "Some attachments' uploads have expired. Tap each one to re-attach it, or long-press to remove it before sending.",
        );
      else showToast("Stashed prompt restored");
    } finally {
      setStashBusy(false);
    }
  }
  /** A stale attachment's file, picked again: the new upload takes its place under the same label. */
  async function reattachStale(index: number) {
    const held = attachments[index];
    if (!held || held.part.type !== "attachment" || stashBusy) return;
    const staleId = held.part.asset_id;
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        multiple: false,
        copyToCacheDirectory: true,
      });
      if (picked.canceled) return;
      const asset = picked.assets[0]!;
      if ((asset.size ?? 0) > MAX_ATTACHMENT_BYTES) {
        setError("Choose a file smaller than 25 MB.");
        return;
      }
      // The replacement takes the stale file's place in the budget, so a
      // larger pick is refused before it uploads when the draft is full.
      const admission = admitFiles(
        {
          count: budget.count - 1,
          bytes: budget.bytes - (held.part.size ?? 0),
        },
        [{ name: asset.name, size: asset.size }],
      );
      if (admission.refused.length) {
        setError(`${asset.name}: ${admission.refused[0]!.reason}`);
        return;
      }
      setStashBusy(true);
      const uploaded = await uploadAsset(
        new File(asset.uri),
        { name: asset.name, mimeType: asset.mimeType },
        uploadOwner,
      );
      setAttachments((current) =>
        current.map((entry, at) =>
          at === index && entry.part.type === "attachment" && entry.part.asset_id === staleId
            ? {
                ...entry,
                part: {
                  type: "attachment" as const,
                  asset_id: uploaded.id,
                  name: uploaded.name,
                  media_type: uploaded.media_type,
                  size: uploaded.size,
                },
              }
            : entry,
        ),
      );
      setStaleAssets((current) => {
        const next = new Set(current);
        next.delete(staleId);
        return next;
      });
      setError("");
    } catch (e) {
      setError(problemFor(e, "attach that file", { params: thread ? { thread_id: thread.id } : { project_id: draft.projectId } }));
    } finally {
      setStashBusy(false);
    }
  }
  function openCapabilities(category = "Skills", fromTrigger = false) {
    replaceTrigger.current = fromTrigger;
    setAdding(false);
    router.push({
      pathname: "/capabilities",
      params: { ...(thread ? { threadId: thread.id } : {}), category },
    });
  }
  // `/clear` needs a daemon with `session.clear.v1` on the thread's machine.
  const canClear = !!thread && !thread.subagent && supportsSessionClear(thread.id);
  const canCompact =
    !!thread && canCompactThread(thread.provider.kind, !!thread.provider_session_id, commands ?? []);
  const actions = [
    { name: "resume", description: "Continue a saved session" },
    { name: "sessions", description: "Browse saved sessions" },
    { name: "attach", description: "Attach files or images" },
    { name: "settings", description: "Open settings" },
    ...(thread
      ? [
          { name: "new", description: "Start a new thread in this project" },
          { name: "fork", description: "Fork from the last reply" },
          ...(sideChatRefusal(thread) === null
            ? [{ name: "side", description: "Ask a side question beside this thread" }]
            : []),
          { name: "activity", description: "Show agents and background tasks" },
          { name: "files", description: "Browse project files" },
          { name: "terminal", description: "Open this thread’s terminal" },
          { name: "changes", description: "Review changes" },
          ...(running
            ? [{ name: "stop", description: "Interrupt the running turn" }]
            : [
                {
                  name: "reconnect",
                  description:
                    "Release the idle agent; resume on your next message",
                },
              ]),
          ...(canCompact && !running
            ? [
                {
                  name: "compact",
                  description: "Compact context and keep the conversation",
                },
              ]
            : []),
          ...(canClear && !running
            ? [{ name: "clear", description: "Start a fresh agent session; the transcript stays" }]
            : []),
        ]
      : []),
  ];
  function runAction(name: string) {
    if (name === "side") {
      // Same entry as the thread menu: most recent side chat, or a new
      // read-only one. The draft stays exactly as typed.
      if (trigger) {
        const next = replaceComposerTrigger(text, trigger);
        setFoldedPastes((prev) => adjustFoldedPastes(prev, text, next.text));
        setText(next.text);
        moveCaret(next.caret);
      }
      if (thread)
        void openSideChat(thread, listedThreads).catch((e) =>
          setError(problemFor(e, "open a side chat", { params: { thread_id: thread.id } })),
        );
      return;
    }
    if (name === "fork") {
      // Menu fork checks the draft like the typed command: attachments
      // (including uploads still landing) or quotes would be stranded in
      // this draft, so refuse and leave the draft untouched.
      const refusal = forkDraftRefusal({
        attachments: attachments.length + uploads.length,
        quotes: quoteChips.length,
      });
      if (refusal) {
        setError(refusal);
        return;
      }
      forkFromLastReply(() => {
        if (trigger) {
          const next = replaceComposerTrigger(text, trigger);
          setFoldedPastes((prev) => adjustFoldedPastes(prev, text, next.text));
          setText(next.text);
          moveCaret(next.caret);
        }
      });
      return;
    }
    if (trigger) {
      const next = replaceComposerTrigger(text, trigger);
      setFoldedPastes((prev) => adjustFoldedPastes(prev, text, next.text));
      setText(next.text);
      moveCaret(next.caret);
    }
    if (name === "attach") {
      void attach();
      return;
    }
    if (name === "settings") {
      router.push("/settings");
      return;
    }
    if (name === "resume" || name === "sessions") {
      router.push("/sessions");
      return;
    }
    if (!thread) return;
    if (name === "new") {
      // Keep the draft's choices; the new-thread route reads them back.
      setDraft({ projectId: thread.project_id });
      router.dismissTo("/new-thread");
      return;
    }
    if (name === "activity") {
      router.push({ pathname: "/tasks", params: { threadId: thread.id } });
      return;
    }
    if (name === "stop") {
      onStop?.();
      return;
    }
    if (name === "clear") {
      void rpc("threads.session.clear", { thread_id: thread.id })
        .then(() => loadThread(thread.id))
        .catch((e) => setError(problemFor(e, "start a new session", { params: { thread_id: thread.id } })));
      return;
    }
    if (name === "compact" || name === "reconnect") {
      void rpc(name === "compact" ? "threads.compact" : "threads.release", {
        thread_id: thread.id,
      })
        .then(() => loadThread(thread.id))
        .catch((e) => setError(problemFor(e, name === "compact" ? "compact the conversation" : "release the session", { params: { thread_id: thread.id } })));
      return;
    }
    router.push({
      pathname: "/workspace",
      params: {
        threadId: thread.id,
        tab:
          name === "files"
            ? "Files"
            : name === "terminal"
              ? "Terminal"
              : "Changes",
      },
    });
  }
  const projectFiles = () =>
    router.push({
      pathname: "/workspace",
      params: thread ? { threadId: thread.id, tab: "Files" } : { projectId: draft.projectId, tab: "Files" },
    });
  const empty =
    !text.trim() && !attachments.length && !uploads.length && !quoteChips.length && !foldedPastes.length;
  const addItems: MenuItem[] = [
    {
      title: "Attach",
      inline: true,
      children: [
        { title: "Camera", icon: "camera", onPress: () => void openCamera() },
        { title: "Photos", icon: "photo", onPress: () => void attach(true) },
        { title: "Files", icon: "paperclip", onPress: () => void attach() },
      ],
    },
    ...(chatOnly ? [] : [{
      title: "Workspace",
      inline: true,
      children: [
        { title: "Project files", icon: "folder.badge.gearshape", onPress: projectFiles },
        ...(thread
          ? [
              {
                title: "Terminal",
                icon: "terminal" as const,
                onPress: () => router.push({ pathname: "/workspace", params: { threadId: thread.id, tab: "Terminal" } }),
              },
            ]
          : []),
      ],
    }] satisfies MenuItem[]),
    {
      title: "Reference",
      inline: true,
      children: [
        {
          title: "Conversation",
          icon: "text.bubble",
          onPress: () =>
            router.push({
              pathname: "/thread-picker",
              params: thread ? { threadId: thread.id, projectId: thread.project_id } : { projectId: draft.projectId },
            }),
        },
        { title: "Skills and plugins", icon: "sparkles", onPress: () => openCapabilities("Skills") },
      ],
    },
    ...(chatOnly ? [] : [{
      title: "Prompt",
      inline: true,
      children: [
        {
          title: "Stash prompt",
          icon: "tray.and.arrow.down",
          disabled: draftEmpty || busy || stashBusy,
          onPress: () => stashCurrent(),
        },
        {
          title: "Copy prompt link",
          icon: "doc.on.doc",
          disabled: draftEmpty || busy || stashBusy,
          onPress: () => copyPromptLink(),
        },
        {
          title: stashEntries.length ? `Stashed prompts (${stashEntries.length})` : "Stashed prompts",
          icon: "tray.2",
          disabled: !stashEntries.length || busy || stashBusy,
          onPress: () => setStashOpen(true),
        },
      ],
    }] satisfies MenuItem[]),
    ...(chatOnly && running && onStop && !empty
      ? [{
          title: stopping ? "Stopping…" : "Stop agent",
          icon: "stop.fill" as const,
          destructive: !stopping,
          disabled: !!stopping,
          onPress: onStop,
        }]
      : []),
  ];
  const modeItems: MenuItem[] = [
    ...(onSteer
      ? [
          {
            title: "Steer now",
            subtitle: "Guide the current turn",
            icon: "location.north" as const,
            checked: promptMode === "steer",
            onPress: () => setPromptMode("steer"),
          },
        ]
      : []),
    {
      title: "Queue follow-up",
      subtitle: "Send when this turn ends",
      icon: "arrow.turn.down.right",
      checked: promptMode === "queue",
      onPress: () => setPromptMode("queue"),
    },
    ...(onStop ? [{ title: stopping ? "Stopping…" : "Stop agent", icon: "stop.fill" as const, destructive: !stopping, disabled: !!stopping, onPress: onStop }] : []),
  ];
  const pasteNotice = foldedPastes.find((paste) => paste.id === pasteNoticeId) ?? null;
  // The inline undo: the chip goes away and the text returns to where it
  // was pasted, anchored pastes after it shifting with the restored text.
  const pasteInline = (paste: FoldedPaste) => {
    const restored = withPasteInline(text, paste);
    setFoldedPastes((prev) =>
      adjustFoldedPastes(prev.filter((entry) => entry.id !== paste.id), text, restored.text),
    );
    if (pasteNoticeId === paste.id) setPasteNoticeId(null);
    setText(restored.text);
    moveCaret(restored.caret);
    input.current?.focus();
  };
  const removeFoldedPaste = (paste: FoldedPaste) => {
    setFoldedPastes((prev) => prev.filter((entry) => entry.id !== paste.id));
    if (pasteNoticeId === paste.id) setPasteNoticeId(null);
  };
  return (
    <View
      style={{
        paddingHorizontal: gutter(windowWidth),
        paddingTop: space.sm,
        paddingBottom: space.sm,
        width: "100%",
        maxWidth: 760,
        alignSelf: "center",
        gap: space.sm,
      }}
    >
      <ErrorBanner error={error} />
      <BranchNotice thread={thread} />
      {stashOpen && (
        <View
          style={{
            borderRadius: radius.lg,
            borderCurve: "continuous",
            backgroundColor: colors.surface,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.line,
            padding: space.md,
            gap: space.xs,
          }}
        >
          <View style={[styles.line, { gap: 8 }]}>
            <T variant="label">Stashed prompts</T>
            <T variant="footnote" tone="secondary">
              {stashEntries.length}
            </T>
            <View style={{ flex: 1 }} />
            <IconButton
              name="xmark"
              label="Close stashed prompts"
              onPress={() => {
                setStashOpen(false);
                input.current?.focus();
              }}
            />
          </View>
          {stashEntries.length ? (
            <EdgeFadeScroll
              keyboardShouldPersistTaps="always"
              style={{
                maxHeight: Math.min(240, caps.trayMaxHeight + 80),
                flexGrow: 0,
              }}
            >
              {stashEntries.map((entry) => {
                const when = new Date(entry.at);
                const meta = [
                  Number.isNaN(when.getTime())
                    ? null
                    : when.toLocaleString(undefined, {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      }),
                  entry.attachments.length
                    ? `${entry.attachments.length} attachment${entry.attachments.length === 1 ? "" : "s"}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <View
                    key={entry.id}
                    style={[styles.line, { gap: 8, minHeight: 44, paddingVertical: 4 }]}
                  >
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <T variant="subhead" numberOfLines={2}>
                        {stashPreview(entry)}
                      </T>
                      {!!meta && (
                        <T variant="footnote" tone="secondary">
                          {meta}
                        </T>
                      )}
                    </View>
                    <Button
                      size="small"
                      label={`Restore stashed prompt: ${stashPreview(entry)}`}
                      disabled={busy || stashBusy}
                      onPress={() => void restoreStash(entry)}
                    >
                      Restore
                    </Button>
                    <IconButton
                      name="trash"
                      label={`Delete stashed prompt: ${stashPreview(entry)}`}
                      disabled={stashBusy}
                      onPress={() => {
                        const discarded = discardPromptStash(entry.id);
                        if (!discarded) {
                          setError("That stashed prompt could not be deleted.");
                          return;
                        }
                        showToast(
                          "Draft discarded",
                          {
                            title: "Undo",
                            icon: "arrow.uturn.backward",
                            onPress: () => {
                              if (!restorePromptStash(discarded.entry, discarded.index))
                                setError("That draft could not be put back. The stash may be full.");
                            },
                          },
                          5000,
                        );
                      }}
                    />
                  </View>
                );
              })}
            </EdgeFadeScroll>
          ) : (
            <T variant="footnote" tone="secondary">
              No stashed prompts. Stash a draft from the + menu to set it aside.
            </T>
          )}
        </View>
      )}
      {cameraOrigin && (
        <ComposerCamera
          origin={cameraOrigin}
          onAttach={landPhoto}
          onAttachVideo={landVideo}
          maxVideoBytes={
            budget.count >= MAX_ATTACHMENTS_PER_MESSAGE
              ? 0
              : recordingCap(
                  MAX_ATTACHMENT_BYTES_PER_MESSAGE - budget.bytes,
                  MAX_ATTACHMENT_BYTES,
                ).maxFileSize
          }
          onClosed={finishCamera}
        />
      )}
      {addOrigin && (
        <MorphingMenu
          origin={addOrigin}
          anchorRef={addButton}
          open={adding}
          placement="above"
          preferredWidth={224}
          sourceIcon="plus"
          closingMotion="attachment"
          dismissLabel="Dismiss attachment menu"
          scrim
          onClose={() => setAdding(false)}
          onClosed={finishAddClose}
        >
          <MenuPanel items={addItems} onSelect={(item) => chooseAddAction(item.onPress ?? (() => {}))} />
        </MorphingMenu>
      )}
      {modeOrigin && (
        <MorphingMenu
          origin={modeOrigin}
          open={modeOpen}
          placement="above"
          sourceIcon="chevron.down"
          dismissLabel="Close send options"
          scrim
          onClose={() => setModeOpen(false)}
          onClosed={() => setModeOrigin(null)}
        >
          <MenuPanel
            items={modeItems}
            onSelect={(item) => {
              setModeOpen(false);
              item.onPress?.();
            }}
          />
        </MorphingMenu>
      )}
      {suggestionsOpen && trigger && (
        <ComposerSuggestions
          trigger={trigger}
          projectId={thread?.project_id ?? draft.projectId}
          provider={thread?.provider.kind ?? draft.provider}
          instance={thread?.provider.instance ?? draft.instance}
          threadId={thread?.id}
          commands={(commands ?? []).filter(
            (c) => c.name !== "compact" || !canCompact || (thread.provider.kind === "omp" && !!c.subcommands?.length),
          )}
          actions={actions}
          attachments={draftMentions}
          palMentionsSupported={palMentionsSupported}
          onPickAttachment={(label) => {
            const next = insertComposerPart(
              text,
              selection,
              { type: "text", text: `@${label}` },
              true,
              undefined,
              activeContinuation?.start ?? null,
            );
            setMentionContinuation(null);
            if (triggerKey) setDismissed(triggerKey);
            setFoldedPastes((prev) => adjustFoldedPastes(prev, text, next.text));
            setText(next.text);
            moveCaret(next.caret);
            input.current?.focus();
          }}
          onAction={runAction}
          onCatalog={setSkillCatalog}
          onDismiss={() => { setMentionContinuation(null); setDismissed(triggerKey); }}
          onEmptySpace={clearMentionContinuation}
          onPick={(part) => {
            // An attachment picked from the menu counts against the same budget.
            if (part.type === "attachment" && partToken(part) === null) {
              const admission = admitFiles(budget, [
                { name: part.name, size: part.size },
              ]);
              if (admission.refused.length) {
                setError(
                  `${part.name}: ${admission.refused[0]!.reason}`,
                );
                return;
              }
            }
            const literal = pickedToken(part, selectedParts) ?? undefined;
            const next = insertComposerPart(text, selection, part, true, literal, activeContinuation?.start ?? null);
            setMentionContinuation(null);
            if (triggerKey) setDismissed(triggerKey);
            setFoldedPastes((prev) => adjustFoldedPastes(prev, text, next.text));
            setText(next.text);
            moveCaret(next.caret);
            if (partToken(part) !== null)
              setSelectedParts((previous) =>
                previous.some((p) => sameReference(p, part)) ? previous : [...previous, part],
              );
            else if (part.type !== "text")
              setAttachments((previous) =>
                appendDraftAttachments(previous, [part], uploads.map((entry) => entry.meta.label)),
              );
            input.current?.focus();
          }}
        />
      )}

      <Animated.View
        ref={composerBounds}
        collapsable={false}
        style={[
          composerMotion,
          {
            borderRadius: COMPOSER_PLATE_RADIUS,
            borderCurve: "continuous",
            overflow: "hidden",
            backgroundColor: solid ? colors.raised : dark ? "#202B36ED" : "#FFFFFFEA",
            borderWidth: 1,
            borderColor: dark ? "#A1D8FF59" : colors.line,
            padding: space.xs,
            boxShadow: dark ? undefined : "0 2px 10px #00000012",
          },
        ]}
      >
        {!departed && draftPalChips.length > 0 && (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: space.xs,
              paddingHorizontal: space.xs,
              paddingTop: space.xs,
            }}
          >
            {draftPalChips.map((chip) => {
              const livePal = palsState.pals.find((candidate) => candidate.id === chip.palId);
              const name = livePal?.profile.name.trim() || chip.displayName;
              return (
                <View
                  key={chip.palId}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    backgroundColor: colors.raised,
                    borderRadius: radius.full,
                    paddingStart: 6,
                    paddingEnd: 4,
                    paddingVertical: 3,
                    maxWidth: "100%",
                  }}
                >
                  <ConsultationPalAvatar
                    pal={livePal}
                    palId={chip.palId}
                    name={name}
                    size={18}
                  />
                  <T variant="caption" numberOfLines={1} style={{ fontWeight: "500", flexShrink: 1 }}>
                    {name}
                  </T>
                  <Tap
                    label={`Remove ${name}`}
                    disabled={busy}
                    hitSlop={{ top: 10, bottom: 10, left: 6, right: 10 }}
                    onPress={() => {
                      const nextText = stripMentionToken(text, chip.token);
                      const nextParts = selectedParts.filter(
                        (part) => !(part.type === "mention" && part.path === chip.part.path),
                      );
                      setFoldedPastes((prev) => adjustFoldedPastes(prev, text, nextText));
                      setText(nextText);
                      setSelectedParts(nextParts);
                      moveCaret(Math.min(selection.end, nextText.length));
                      if (
                        thread?.id &&
                        !nextParts.some(
                          (part) => part.type === "mention" && parseKokoMention(part.path)?.kind === "pal",
                        )
                      ) {
                        setPendingReplyConsultation(thread.id, null);
                      }
                    }}
                    style={{
                      minWidth: 22,
                      minHeight: 22,
                      alignItems: "center",
                      justifyContent: "center",
                      borderRadius: radius.full,
                    }}
                  >
                    <Icon name="xmark" size={11} color={colors.secondary} />
                  </Tap>
                </View>
              );
            })}
          </View>
        )}
        {!departed && quoteChips.length > 0 && (
          <View style={{ gap: space.xs, padding: space.xs }}>
            {quoteChips.map((chip) => (
              <QuoteChipRow
                key={chip.id}
                chip={chip}
                draftKey={quoteKey}
                currentThreadId={thread?.id}
                sourceAvailable={quoteChipJumpAvailable(chip, {
                  currentThreadId: thread?.id,
                  listedThreadIds,
                  listsReady,
                  omittedByProject,
                })}
                editing={editingQuote === chip.id}
                onEdit={() => setEditingQuote(editingQuote === chip.id ? null : chip.id)}
              />
            ))}
          </View>
        )}
        {!departed && (attachments.length > 0 || uploads.length > 0 || foldedPastes.length > 0) && (
          <View>
            <EdgeFadeScroll
              scrollRef={attachmentScroll}
              onContentSizeChange={() => {
                if (pendingLanding.current) {
                  attachmentScroll.current?.scrollToEnd({ animated: false });
                  requestAnimationFrame(() =>
                    requestAnimationFrame(measureLanding),
                  );
                }
              }}
              keyboardShouldPersistTaps="always"
              style={{ maxHeight: caps.trayMaxHeight, flexGrow: 0 }}
              contentContainerStyle={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: space.sm,
                padding: space.xs,
              }}
            >
              {attachments.map((entry, index) => {
                const part = entry.part;
                const mention = entry.label ? `@${entry.label}` : null;
                const stale =
                  part.type === "attachment" && staleAssets.has(part.asset_id);
                const key = sendPartKey(part, index);
                const localUri =
                  part.type === "attachment"
                    ? attachmentUris.current.get(part.asset_id)
                    : undefined;
                const original = imageSource(part, localUri);
                // A chip loads the thumbnail, falling back to the original.
                const thumb = localUri ? undefined : thumbnailSource(part);
                const source = thumb ?? original;
                return (
                  <Animated.View
                    key={key}
                    style={{
                      opacity:
                        part.type === "attachment" &&
                        part.asset_id === landingAsset
                          ? 0
                          : 1,
                    }}
                    layout={
                      reduced || landingAsset || busy
                        ? undefined
                        : COMPOSER_REFLOW
                    }
                    entering={landingAsset ? undefined : ATTACH_ENTER}
                    exiting={busy ? undefined : ATTACH_EXIT}
                  >
                    <Tap
                      label={
                        stale && part.type === "attachment"
                          ? `Re-attach ${part.name}${mention ? ` (${mention})` : ""}. Its upload has expired`
                          : part.type === "attachment" && (isTextAttachment(part.name, part.media_type) || (!!thread?.id && isPdfAttachment(part.name, part.media_type)))
                            ? `Preview ${part.name}${mention ? ` (${mention})` : ""}`
                            : `Remove ${contextLabel(part)}${mention ? ` (${mention})` : ""}`
                      }
                      hint={stale ? "Long press to remove it instead" : undefined}
                      disabled={busy || stashBusy}
                      onPress={() => {
                        // An expired upload re-attaches in place; long press removes it.
                        if (stale) {
                          void reattachStale(index);
                          return;
                        }
                        // Text and PDF attachments preview; removal lives in the preview. Other chips remove on tap, as before.
                        if (part.type === "attachment" && (isTextAttachment(part.name, part.media_type) || (!!thread?.id && isPdfAttachment(part.name, part.media_type)))) {
                          setPreviewingAttachment(index);
                          return;
                        }
                        setAttachments((previous) =>
                          previous.filter((_, i) => i !== index),
                        );
                      }}
                      onLongPress={
                        stale
                          ? () =>
                              setAttachments((previous) =>
                                previous.filter((_, i) => i !== index),
                              )
                          : undefined
                      }
                      style={{
                        borderRadius: radius.md,
                        borderCurve: "continuous",
                        backgroundColor: stale ? colors.negativeSoft : colors.raised,
                        borderWidth: stale ? 1 : 0,
                        borderColor: colors.negative,
                        overflow: "hidden",
                      }}
                    >
                      <View
                        collapsable={false}
                        ref={(view) => {
                          if (view) attachmentViews.current.set(key, view);
                          else attachmentViews.current.delete(key);
                        }}
                        style={
                          source
                            ? { width: ATTACHMENT_THUMB, height: ATTACHMENT_THUMB }
                            : {
                                ...styles.line,
                                paddingLeft: space.md,
                                paddingRight: 36,
                                maxWidth: attachmentChipMaxWidth(windowWidth),
                              }
                        }
                      >
                        {source ? (
                          <AuthedImage
                            source={source}
                            fallbackSource={thumb ? original : undefined}
                            accessibilityLabel={contextLabel(part)}
                            style={{
                              width: ATTACHMENT_THUMB,
                              height: ATTACHMENT_THUMB,
                              borderRadius: radius.md,
                            }}
                            resizeMode="cover"
                          />
                        ) : (
                          <>
                            <Icon
                              color={stale ? colors.negative : colors.secondary}
                              name={draftPartIcon(part, stale)}
                              size={15}
                            />
                            {part.type === "attachment" || part.type === "file_mention" ? (
                              <ChipFileName name={contextLabel(part)} />
                            ) : (
                              <T
                                variant="footnote"
                                numberOfLines={1}
                                style={{ flexShrink: 1 }}
                              >
                                {contextLabel(part)}
                              </T>
                            )}
                            {mention && (
                              <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1, minWidth: 0 }}>
                                {mention}
                              </T>
                            )}
                            {stale && (
                              <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1, minWidth: 0 }}>
                                Upload expired
                              </T>
                            )}
                          </>
                        )}
                      </View>
                      {source && (mention || stale) && (
                        <View
                          pointerEvents="none"
                          style={{
                            position: "absolute",
                            left: 3,
                            bottom: 3,
                            borderRadius: radius.full,
                            paddingHorizontal: 6,
                            paddingVertical: 2,
                            backgroundColor: colors.surface,
                          }}
                        >
                          <T variant="caption" tone={stale ? "negative" : undefined}>
                            {stale ? "expired · re-attach" : mention}
                          </T>
                        </View>
                      )}
                      <View
                        pointerEvents="none"
                        style={
                          source
                            ? {
                                position: "absolute",
                                right: 2,
                                top: 2,
                                borderRadius: radius.full,
                                padding: 5,
                                backgroundColor: colors.surface,
                              }
                            : {
                                position: "absolute",
                                right: 0,
                                top: 0,
                                bottom: 0,
                                width: 36,
                                alignItems: "center",
                                justifyContent: "center",
                              }
                        }
                      >
                        <Icon
                          name={draftPartOverlayIcon(part, stale)}
                          color={stale ? colors.negative : colors.secondary}
                          size={12}
                        />
                      </View>
                    </Tap>
                  </Animated.View>
                );
              })}
              {uploads.map((entry) => (
                <UploadChip
                  key={`upload:${entry.id}`}
                  entry={entry}
                  hidden={entry.id === landingAsset}
                  busy={busy}
                  reduced={reduced}
                  windowWidth={windowWidth}
                  registerView={(view) => {
                    const key = `upload:${entry.id}`;
                    if (view) attachmentViews.current.set(key, view);
                    else attachmentViews.current.delete(key);
                  }}
                  onRetry={() => attachmentQueue(queueKey).retry(entry.id)}
                  onCancel={() => attachmentQueue(queueKey).cancel(entry.id)}
                  onPreview={() => setPreviewingUpload(entry.id)}
                />
              ))}
              {foldedPastes.map((paste) => (
                <Animated.View
                  key={`paste:${paste.id}`}
                  layout={reduced || busy ? undefined : COMPOSER_REFLOW}
                  entering={ATTACH_ENTER}
                  exiting={busy ? undefined : ATTACH_EXIT}
                >
                  <View
                    style={{
                      borderRadius: radius.md,
                      borderCurve: "continuous",
                      backgroundColor: colors.raised,
                      overflow: "hidden",
                      maxWidth: attachmentChipMaxWidth(windowWidth),
                    }}
                  >
                    <Tap
                      label={`Preview folded paste ${paste.name}, ${formatBytes(paste.bytes)}`}
                      disabled={busy}
                      onPress={() => setPasteNoticeId(paste.id)}
                      style={{ paddingLeft: space.md, paddingRight: 36, paddingVertical: space.sm }}
                    >
                      <View style={styles.line}>
                        <Icon name="doc.plaintext" size={15} color={colors.secondary} />
                        <ChipFileName name={paste.name} />
                        <T variant="footnote" tone="secondary">
                          {formatBytes(paste.bytes)}
                        </T>
                      </View>
                    </Tap>
                    <Tap
                      label={`Remove folded paste ${paste.name}`}
                      disabled={busy}
                      onPress={() => removeFoldedPaste(paste)}
                      hitSlop={10}
                      style={{
                        position: "absolute",
                        right: 0,
                        top: 0,
                        bottom: 0,
                        minWidth: 36,
                        paddingHorizontal: space.sm,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Icon name="xmark" size={12} color={colors.secondary} />
                    </Tap>
                  </View>
                </Animated.View>
              ))}
            </EdgeFadeScroll>
            {showAttachmentBudget(attachments.length, uploads.length) && (
              <T
                variant="caption"
                tone="secondary"
                accessibilityLabel={`Attachments ${budgetLabel(budget)}`}
                style={{
                  paddingHorizontal: space.sm,
                  paddingTop: space["2xs"],
                  paddingBottom: space["2xs"],
                  fontVariant: ["tabular-nums"],
                }}
              >
                {`Attachments ${budgetLabel(budget)}`}
              </T>
            )}
          </View>
        )}

        {previewingUpload !== null &&
          (() => {
            const entry = uploads.find((e) => e.id === previewingUpload);
            if (!entry?.result) return null;
            if (isPdfAttachment(entry.result.name, entry.result.media_type) && entry.meta.owner?.threadId) {
              return (
                <PdfPreviewModal
                  threadId={entry.meta.owner.threadId}
                  assetId={entry.result.asset_id}
                  name={entry.result.name}
                  owner={entry.meta.owner}
                  onRemove={() => attachmentQueue(queueKey).cancel(entry.id)}
                  onClose={() => setPreviewingUpload(null)}
                />
              );
            }
            return (
              <AttachmentTextPreview
                assetId={entry.result.asset_id}
                name={entry.result.name}
                size={entry.result.size}
                owner={{ threadId: thread?.id }}
                onRemove={() => attachmentQueue(queueKey).cancel(entry.id)}
                onClose={() => setPreviewingUpload(null)}
              />
            );
          })()}

        {previewingAttachment !== null &&
          attachments[previewingAttachment]?.part.type === "attachment" && (
            isPdfAttachment(attachments[previewingAttachment].part.name, attachments[previewingAttachment].part.media_type) && thread?.id ? (
              <PdfPreviewModal
                threadId={thread.id}
                assetId={attachments[previewingAttachment].part.asset_id}
                name={attachments[previewingAttachment].part.name}
                owner={{ threadId: thread.id }}
                onRemove={() =>
                  setAttachments((previous) =>
                    previous.filter((_, i) => i !== previewingAttachment),
                  )
                }
                onClose={() => setPreviewingAttachment(null)}
              />
            ) : (
              <AttachmentTextPreview
                assetId={attachments[previewingAttachment].part.asset_id}
                name={attachments[previewingAttachment].part.name}
                size={attachments[previewingAttachment].part.size}
                owner={{ threadId: thread?.id }}
                onRemove={() =>
                  setAttachments((previous) =>
                    previous.filter((_, i) => i !== previewingAttachment),
                  )
                }
                onClose={() => setPreviewingAttachment(null)}
              />
            )
          )}

        {!departed && pasteNotice && (
          <View
            style={{
              borderRadius: radius.md,
              borderCurve: "continuous",
              backgroundColor: colors.raised,
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              gap: space.xs,
              marginHorizontal: space.xs,
              marginBottom: space.xs,
            }}
          >
            <View style={styles.line}>
              <Icon name="doc.plaintext" size={15} color={colors.secondary} />
              <T variant="footnote" style={{ flexShrink: 1 }}>
                {`Folded as ${pasteNotice.name} · ${formatBytes(pasteNotice.bytes)} · ${count(pasteNotice.lines, "line")}`}
              </T>
            </View>
            <T variant="footnote" tone="secondary" numberOfLines={2}>
              {pastePreview(pasteNotice.text)}
            </T>
            <View style={[styles.line, { gap: 16, flexWrap: "wrap" }]}>
              <Button
                role="plain"
                size="small"
                label={`Paste ${pasteNotice.name} inline instead`}
                disabled={busy}
                onPress={() => pasteInline(pasteNotice)}
              >
                Paste inline instead
              </Button>
              <Button
                role="plain"
                size="small"
                label={`Remove folded paste ${pasteNotice.name}`}
                disabled={busy}
                onPress={() => removeFoldedPaste(pasteNotice)}
              >
                Remove
              </Button>
              <View style={{ flex: 1 }} />
              <Button
                role="tinted"
                size="small"
                label={`Keep ${pasteNotice.name} folded`}
                disabled={busy}
                onPress={() => setPasteNoticeId(null)}
              >
                Keep folded
              </Button>
            </View>
          </View>
        )}

        <View
          ref={inputBounds}
          collapsable={false}
          style={{ overflow: "hidden" }}
        >
          <TextInput
            underlineColorAndroid="transparent"
            ref={input}
            autoFocus={autoFocus}
            accessibilityLabel={composerInputLabel(running, blockedReason)}
            placeholder={
              departed && sendTransition.flight
                ? ""
                : (placeholderOverride ??
                  (steering
                    ? "Guide the current turn…"
                    : running
                      ? "Ask for follow-up changes…"
                      : thread
                        ? `Reply to ${agentName(thread.provider.kind)}…`
                        : "Ask Koko to build something…"))
            }
            placeholderTextColor={colors.secondary}
            keyboardAppearance={dark ? "dark" : "light"}
            maxFontSizeMultiplier={maxScale("body")}
            value={Platform.OS === "android" ? text : undefined}
            selection={requestedSelection}
            onFocus={() => {
              releasePasteClaim.current = claimFilePaste((event) => {
                const run = attachPastedRef.current(event);
                pastePending.current = run;
                void run.finally(() => {
                  if (pastePending.current === run) pastePending.current = null;
                });
              });
            }}
            onBlur={() => releaseFilePasteFocus()}
            onScroll={(event) =>
              inputScrollY.set(event.nativeEvent.contentOffset.y)
            }
            onChangeText={(value) => {
              // Typing while a send waits on its upload is the next draft,
              // not an edit of the sent one: the completing send clears
              // only its snapshot, so these keystrokes are kept, not eaten.
              if (departed) return;
              onTyped?.(value);
              setRequestedSelection(undefined);
              // A very large paste folds into a chip instead of landing
              // inline (#41); the notice names its size and offers the
              // inline undo, so nothing converts silently. Clipboard
              // pastes come through here, so the scan reads what was
              // inserted, the same insert the thread-link scan reads.
              const folded = scanLargePaste(text, value);
              if (folded) {
                const paste: FoldedPaste = {
                  id: randomUUID(),
                  name: pastedTextName([
                    ...attachments.flatMap((entry) =>
                      entry.part.type === "attachment" ? [entry.part.name] : [],
                    ),
                    ...uploads.map((entry) => entry.meta.name),
                    ...foldedPastes.map((entry) => entry.name),
                  ]),
                  text: folded.text,
                  bytes: folded.bytes,
                  lines: folded.lines,
                  at: folded.at,
                };
                setFoldedPastes((prev) => [
                  ...adjustFoldedPastes(prev, text, folded.draft),
                  paste,
                ]);
                setPasteNoticeId(paste.id);
                setText(folded.draft);
                moveCaret(folded.at);
                return;
              }
              // A pasted thread link (or copied reference) becomes a thread chip; typed text never converts.
              const converted = convertPastedThreadLinks(text, value, selectedParts);
              if (converted) {
                setFoldedPastes((prev) => adjustFoldedPastes(prev, text, converted.text));
                setText(converted.text);
                setSelectedParts(converted.parts);
                moveCaret(converted.caret);
              } else {
                setFoldedPastes((prev) => adjustFoldedPastes(prev, text, value));
                setText(value);
              }
            }}
            onSelectionChange={(event) => {
              const next = event.nativeEvent.selection;
              setSelection(next);
              if (
                next.start === requestedSelection?.start &&
                next.end === requestedSelection.end
              )
                setRequestedSelection(undefined);
            }}
            onContentSizeChange={(event) => {
              inputContentHeight.current = Math.max(
                22,
                event.nativeEvent.contentSize.height - 16,
              );
            }}
            multiline
            editable={!departed}
            {...inputSelection(colors)}
            style={[
              type.body,
              { letterSpacing: 0,
                color: androidHighlight ? "transparent" : colors.ink,
                textAlignVertical: "top",
                minHeight: 40,
                maxHeight: caps.inputMaxHeight,
                paddingHorizontal: 10,
                paddingTop: space.sm,
                paddingBottom: space.sm,
              },
              // A mostly Arabic or Hebrew draft reads right to left, even
              // when it opens with an English term; a fresh empty line
              // after it keeps that side. One input carries one direction,
              // so the draft as a whole decides, code and URLs aside.
              majorityDirection(text) === "rtl"
                ? { writingDirection: "rtl" as const, textAlign: "right" as const }
                : null,
            ]}
          >
            {Platform.OS === "android" ? undefined : highlightedText}
          </TextInput>
          {androidHighlight && (
            <Animated.View
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[
                {
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  paddingHorizontal: 10,
                  paddingVertical: space.sm,
                },
                highlightMotion,
              ]}
            >
              {highlightedText}
            </Animated.View>
          )}
          {Platform.OS === "android" &&
            ["@", "$", "#"].map((marker) => (
              <Text
                key={`${marker}:${fontScale}:${textScale}`}
                aria-hidden
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                pointerEvents="none"
                onLayout={(event) => {
                  const width = event.nativeEvent.layout.width;
                  setMarkerWidths((current) =>
                    current[marker] === width
                      ? current
                      : { ...current, [marker]: width },
                  );
                }}
                maxFontSizeMultiplier={maxScale("body")}
                style={[
                  type.body,
                  {
                    letterSpacing: 0,
                    position: "absolute",
                    top: 0,
                    left: 0,
                    opacity: 0,
                  },
                ]}
              >
                {marker}
              </Text>
            ))}
        </View>
        <ComposerControls
          thread={thread}
          chatOnly={chatOnly}
          disabled={disabled}
          leading={
            <Animated.View ref={addButton} collapsable={false}>
              <IconButton
                name="plus"
                label={adding ? "Close attachment menu" : "Add to message"}
                onPress={() => {
                  if (adding) {
                    setAdding(false);
                    return;
                  }
                  measureTrigger(addButton.current, (rect) => {
                    setAddOrigin(rect);
                    setAdding(true);
                  });
                }}
                disabled={disabled || busy}
              />
            </Animated.View>
          }
          trailing={
            <View style={[styles.line, { gap: 0 }]}>
              {running && !chatOnly && (
                <View ref={modeButton} collapsable={false}>
                  <Tap
                    label={`${steering ? "Steer now" : "Queue follow-up"}. Change send mode`}
                    disabled={busy}
                    onPress={() => {
                      measureTrigger(modeButton.current, (rect) => {
                        setModeOrigin(rect);
                        setModeOpen(true);
                      });
                    }}
                    style={{ width: 44, alignItems: "center" }}
                  >
                    <Icon
                      name={
                        steering ? "arrow.up.right" : "arrow.turn.down.right"
                      }
                      size={18}
                      color={colors.secondary}
                    />
                  </Tap>
                </View>
              )}
              {(() => {
                const hasPalMentions = draftPalChips.length > 0;
                const stopPalOnly =
                  !!thread &&
                  empty &&
                  shouldStopConsultationsWhenIdle({
                    running,
                    activeConsultationCount: activeConsultations.length,
                  });
                const palStopPending = stopPalOnly && palStopping;
                const isStopping = (stopping && (empty || chatOnly)) || palStopPending;
                const isStopAction = (running && onStop && empty) || stopPalOnly;
                return (
                  <SendButton
                    state={
                      isStopping
                        ? "stopping"
                        : isStopAction
                          ? "stop"
                          : empty
                            ? "empty"
                            : "ready"
                    }
                    icon={
                      running && !steering && !chatOnly && !hasPalMentions
                        ? "arrow.turn.down.right"
                        : "arrow.up"
                    }
                    label={
                      isStopping
                        ? "Stopping…"
                        : stopPalOnly
                          ? "Stop Pal consultations"
                          : running && onStop && empty
                            ? "Stop agent"
                            : steering
                              ? "Steer now"
                              : hasPalMentions
                                ? "Send message"
                                : running && !chatOnly
                                  ? "Queue follow-up"
                                  : "Send message"
                    }
                    onPress={() => {
                      if (isStopping) return;
                      if (stopPalOnly && thread) {
                        setPalStopping(true);
                        void stopPalConsultation(thread.id)
                          .catch((e) => {
                            setPalStopping(false);
                            setError(problemFor(e, "stop Pal consultations", { params: { thread_id: thread.id } }));
                          });
                      } else if (running && onStop && empty) {
                        onStop();
                      } else {
                        void send();
                      }
                    }}
                    disabled={
                      disabled ||
                      busy ||
                      stashBusy ||
                      isStopping ||
                      (empty && !isStopAction)
                    }
                  />
                );
              })()}
            </View>
          }
        />
      </Animated.View>
      {stashBusy && (
        <T variant="footnote" tone="secondary" accessibilityLiveRegion="polite">
          Checking stashed attachments…
        </T>
      )}
      {(busy || uploads.some((entry) => entry.state === "queued" || entry.state === "uploading")) && (
        <T variant="footnote" tone="secondary" accessibilityLiveRegion="polite">
          {busy && running && !chatOnly && draftPalChips.length === 0
            ? steering
              ? "Steering…"
              : "Queueing follow-up…"
            : busy
              ? uploads.some((entry) => entry.state !== "done")
                ? "Attaching files…"
                : "Sending…"
              : "Attaching files…"}
        </T>
      )}
    </View>
  );
});

import * as Clipboard from "expo-clipboard";
import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, { useAnimatedRef } from "react-native-reanimated";
import {
  measureSendView,
  useSendTransition,
} from "../components/liquid/SendTransition";
import {
  matchesSend,
  sendPartKey,
  type SendRect,
} from "../state/sendTransition";
import type { Block } from "../state/transcript";
import { useShareMessageAsImage } from "./shareImage";
import { useTextScale, useTheme, useType } from "../ui/theme";
import { Button, T, Tap } from "../ui/primitives";
import { ContextMenu, type MenuItem } from "../ui/ActionMenu";
import { showToast } from "../ui/Toast";
import { radius, space } from "../ui/theme";
import { groupInlineParts, inlineTextRuns } from "../state/inlineMessage";
import { usePals } from "../state/pals";
import { InlineRuns } from "./InlineToken";
import { createNote } from "../state/notes";
import { savedMessageMarkdown } from "../state/notesModel";
import { newChatFromMessage, openQuotePart, quoteMessage } from "../state/quote";
import { errorText, getState, useThreadValue } from "../state/runtime";
import { isMessagePinned, setMessagePin } from "../state/pins";
import type { ThreadState } from "../state/transcript";
import { confirmEditFromHere } from "./EditedFiles";
import { Lightbox } from "./Lightbox";
import { AttachmentPreviewPager } from "./AttachmentPreviewPager";
import { AttachmentTextPreview } from "./AttachmentTextPreview";
import { PdfPreviewModal } from "./PdfViewer";
import { previewableAttachments } from "../state/attachmentPager";
import { LongPressArea } from "./LongPressArea";
import { dismissPending, editPending, retryPending, usePendingSend } from "../state/pendingSends";
import { machineName } from "../state/outbox";
import { interactionModeLabel } from "../state/interactionMode";
import { updateWaitingLabel, waitingLabel } from "../../../../packages/koko-client/src/pendingSends";
import {
  USER_MESSAGE_CLAMP_LINES,
  clampLinesOverflow,
} from "../../../../packages/koko-client/src/messageClamp";
import { MessagePart, imageSource, thumbnailSource } from "./MessagePart";
import { useFindQuery } from "../ui/FindHighlight";
import { AuthedImage } from "../ui/AuthedImage";
import { useOwnBubbleColor } from "../state/ownBubbleColor";
import { ownBubbleFill } from "../../../../packages/koko-client/src/ownBubbleColor";

/** The message as text: its words and mentions, in order. */
const messageText = (parts: Extract<Block, { kind: "user" }>["message"]["parts"]) =>
  inlineTextRuns(parts.filter((part) => part.type !== "image" && part.type !== "attachment")).map((run) => run.text).join("");

/** Long-press on your own message: Edit from here, Copy, Quote, New chat, Share as image, Save to note and Pin. */
function bubbleMenu(
  block: Extract<Block, { kind: "user" }>,
  threadId: string,
  editable: boolean,
  shareImage?: (markdown: string, threadId?: string, plain?: boolean) => Promise<void>,
  pinned = false,
): MenuItem[] {
  const text = messageText(block.message.parts);
  return [
    {
      title: pinned ? "Unpin message" : "Pin message",
      icon: pinned ? "pin.slash" as const : "pin" as const,
      onPress: () => void setMessagePin(threadId, block.id, !pinned)
        .then(() => showToast(pinned ? "Unpinned" : "Pinned"))
        .catch((e) => showToast(errorText(e, pinned ? "unpin this message" : "pin this message"))),
    },
    ...(editable
      ? [{ title: "Edit from here", icon: "pencil" as const, onPress: () => confirmEditFromHere(threadId, block.turnId, block.message.parts) }]
      : []),
    ...(text.trim()
      ? [{ title: "Copy", icon: "doc.on.doc" as const, onPress: () => void Clipboard.setStringAsync(text).then(() => showToast("Copied")) }]
      : []),
    ...(text.trim()
      ? [
          { title: "Quote", icon: "quote.bubble" as const, onPress: () => quoteMessage(text, { threadId, seq: block.seq, messageId: block.id, turnId: block.turnId, role: "user" }) },
          { title: "Quote part", icon: "quote.bubble" as const, onPress: () => openQuotePart(text, { threadId, seq: block.seq, messageId: block.id, turnId: block.turnId, role: "user" }) },
          { title: "New chat from message", icon: "square.and.pencil" as const, onPress: () => newChatFromMessage(text, { threadId, seq: block.seq, messageId: block.id, turnId: block.turnId, role: "user" }) },
        ]
      : []),
    ...(text.trim() && shareImage
      ? [{ title: "Share as image", icon: "square.and.arrow.up" as const, onPress: () => void shareImage(text, threadId, true) }]
      : []),
    ...(text.trim()
      ? [
          {
            title: "Save to note",
            icon: "note.text.badge.plus" as const,
            onPress: () => {
              const thread = getState().threads.find((candidate) => candidate.id === threadId);
              const body = savedMessageMarkdown(text, thread?.title ?? "", threadId, block.seq);
              void createNote({ projectId: thread?.project_id ?? null, body })
                .then((note) => showToast("Saved to a new note", { title: "Open", onPress: () => router.push({ pathname: "/note", params: { id: note.id } }) }))
                .catch((e) => showToast(errorText(e, "save the note")));
            },
          },
        ]
      : []),
  ];
}

/** The attached-images row above a message bubble. */
function ImagesRow({
  images,
  tileSize,
  threadId,
  localUris,
  register,
  onOpen,
  colors,
}: {
  images: { part: Extract<Block, { kind: "user" }>["message"]["parts"][number]; index: number }[];
  tileSize: number;
  threadId: string;
  localUris: { current: Map<number, string> };
  register: (index: number, view: View | null) => void;
  onOpen: (index: number) => void;
  colors: ReturnType<typeof useTheme>["colors"];
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={images.length > 1}
      accessibilityLabel={
        images.length > 1
          ? `${images.length} attached images. Swipe horizontally to browse`
          : undefined
      }
      style={{ alignSelf: "flex-end", maxWidth: "100%" }}
      contentContainerStyle={{ gap: 10 }}
    >
      {images.map(({ part, index }) => (
        <Tap
          key={index}
          label={`Open image ${images.findIndex((image) => image.index === index) + 1} of ${images.length}`}
          onPress={() => onOpen(index)}
          static
          style={{ width: tileSize, height: tileSize }}
        >
          <View
            collapsable={false}
            ref={(view) => register(index, view)}
            style={{
              width: tileSize,
              height: tileSize,
              borderRadius: radius.lg,
              borderCurve: "continuous",
              overflow: "hidden",
              backgroundColor: colors.raised,
            }}
          >
            {/* A tile loads the daemon's thumbnail, falling back to the original; opening it loads the original. */}
            <AuthedImage
              source={
                localUris.current.get(index)
                  ? imageSource(part, localUris.current.get(index), { threadId })
                  : (thumbnailSource(part, { threadId }) ??
                    imageSource(part, undefined, { threadId }))
              }
              fallbackSource={
                localUris.current.get(index)
                  ? undefined
                  : imageSource(part, undefined, { threadId })
              }
              fadeDuration={0}
              resizeMode="cover"
              style={{ width: "100%", height: "100%" }}
            />
          </View>
        </Tap>
      ))}
    </ScrollView>
  );
}

export function UserMessageBubble({
  block,
  threadId,
}: {
  block: Extract<Block, { kind: "user" }>;
  threadId: string;
}) {
  const { colors } = useTheme();
  const { color: ownColor } = useOwnBubbleColor();
  const bubbleFill = ownBubbleFill(ownColor, colors.ink, colors.raised);
  const pals = usePals();
  const palNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const mention of block.pal_mentions ?? []) {
      if (mention.display_name.trim()) map.set(mention.pal_id, mention.display_name.trim());
    }
    for (const pal of pals.pals) {
      if (pal.profile.name.trim()) map.set(pal.id, pal.profile.name.trim());
    }
    return map;
  }, [block.pal_mentions, pals.pals]);
  const shareImage = useShareMessageAsImage();
  const pinned = useThreadValue(threadId, useCallback((snapshot: ThreadState) => isMessagePinned(snapshot.pins ?? [], block.id), [block.id]));
  const { height, width, fontScale } = useWindowDimensions();
  const { textScale } = useTextScale();
  const [viewing, setViewing] = useState<number | null>(null);
  // Long messages clamp to a line budget with a fade and Show more (#286). The
  // choice and the measured line count are keyed by block id, so a recycled
  // row never inherits another message's expansion.
  const typography = useType();
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  // A landed find result shows its match, so the clamp lifts for that row.
  const findQuery = useFindQuery();
  const expanded = expandedFor === block.id || !!findQuery;
  const [measured, setMeasured] = useState<{ id: string; lines: number } | null>(null);
  const lineHeight = typography.body.lineHeight;
  const overflowing =
    measured?.id === block.id &&
    clampLinesOverflow(measured.lines, USER_MESSAGE_CLAMP_LINES);
  const shut = !expanded;
  const textSurface = useRef<View>(null);
  const { flight, outgoing, land } = useSendTransition();
  const failed = usePendingSend(threadId, block.id);
  const pending =
    outgoing?.key === block.id && outgoing.threadId === threadId
      ? outgoing
      : null;
  const localUris = useRef(new Map<number, string>());
  if (pending)
    pending.message.parts.forEach((part, index) => {
      const uri = pending.sources[sendPartKey(part, index)]?.uri;
      if (uri) localUris.current.set(index, uri);
    });
  const bubble = useAnimatedRef<View>();
  const parts = useRef(new Map<string, View>());
  const matching =
    !!flight && matchesSend(flight, threadId, block.id, block.message);
  const measure = useCallback(async () => {
    if (!matching || !flight || flight.destination) return;
    // Measure the complete destination together. Serial bridge round trips
    // sampled different keyboard frames and left the source waiting in midair.
    const entries = [...parts.current];
    const [bounds, surface, ...rects] = await Promise.all([
      measureSendView(bubble.current),
      measureSendView(textSurface.current),
      ...entries.map(([, view]) => measureSendView(view)),
    ]);
    if (!bounds || bounds.y + bounds.height <= 0 || bounds.y >= height) return;
    const measured: Record<string, SendRect> = {};
    rects.forEach((rect, index) => {
      if (rect) measured[entries[index]![0]] = rect;
    });
    land(flight.id, {
      bubble: bounds,
      surface: surface ?? undefined,
      parts: measured,
      bubbleRef: bubble,
    });
  }, [matching, flight, height, land]);
  useEffect(() => {
    if (!matching) return;
    void measure();
  }, [matching, measure]);
  const images = block.message.parts
    .map((part, index) => ({ part, index }))
    .filter(
      ({ part }) =>
        part.type === "image" ||
        (part.type === "media" && part.media.mime.startsWith("image/")) ||
        (part.type === "attachment" && part.media_type.startsWith("image/")),
    );
  const body = block.message.parts
    .map((part, index) => ({ part, index }))
    .filter(({ index }) => !images.some((image) => image.index === index));
  const groups = groupInlineParts(body);
  // The clamp covers a pure text-and-mentions message, the pasted wall; a body
  // with attachment rows keeps its full height rather than folding them away.
  const clampable = groups.length === 1 && groups[0]!.inline;
  // The whole message rides along so an `@image1` in the text is a token
  // only when the message actually carries attachments.
  const runs = clampable
    ? inlineTextRuns(
        groups[0]!.entries.map(({ part }) => part),
        block.message.parts,
        palNames,
      )
    : null;
  const runNodes = runs ? <InlineRuns runs={runs} /> : null;
  const modeLabel = interactionModeLabel(block.interactionMode);
  const tileSize = Math.min(220, (width - 48) * 0.72);
  const register = (index: number, view: View | null) => {
    const part = matching
      ? flight?.message.parts[index]
      : block.message.parts[index];
    if (!part) return;
    const key = sendPartKey(part, index);
    if (view) parts.current.set(key, view);
    else parts.current.delete(key);
  };
  // Several previewable attachments page together in message order; a
  // single one keeps its existing preview exactly.
  const attachmentPreview = () => {
    if (viewing === null) return null;
    const items = previewableAttachments(block.message.parts);
    if (items.length > 1)
      return (
        <AttachmentPreviewPager
          parts={block.message.parts}
          initialPartIndex={viewing}
          threadId={threadId}
          localUriFor={(partIndex) => localUris.current.get(partIndex)}
          onClose={() => setViewing(null)}
        />
      );
    const part = block.message.parts[viewing]!;
    if (part.type === "attachment" && items[0]?.kind === "text")
      return (
        <AttachmentTextPreview
          assetId={part.asset_id}
          name={part.name}
          size={part.size}
          owner={{ threadId }}
          onClose={() => setViewing(null)}
        />
      );
    if ((part.type === "attachment" || part.type === "media") && items[0]?.kind === "pdf")
      return (
        <PdfPreviewModal
          threadId={threadId}
          assetId={part.type === "attachment" ? part.asset_id : part.media.hash}
          name={part.type === "attachment" ? part.name : "Document.pdf"}
          owner={{ threadId }}
          onClose={() => setViewing(null)}
        />
      );
    return (
      <Lightbox
        source={imageSource(part, localUris.current.get(viewing), { threadId })}
        thumbnailSource={thumbnailSource(part, { threadId })}
        label={part.type === "attachment" ? part.name : "Attached image"}
        onClose={() => setViewing(null)}
      />
    );
  };
  return (
    <>
      <Animated.View
        ref={bubble}
        collapsable={false}
        onLayout={() => {
          void measure();
        }}
        style={{
          alignSelf: "flex-end",
          maxWidth: "94%",
          width: images.length > 1 ? "100%" : undefined,
          gap: space.sm,
          opacity: matching ? 0 : 1,
        }}
      >
        {images.length > 0 && body.length === 0 && !failed && (
          // An image-only message has no text bubble to long-press; the images carry the menu.
          <ContextMenu items={bubbleMenu(block, threadId, true, shareImage, pinned)} title="Your message" surface="transparent" radius={radius.lg} style={{ alignSelf: "flex-end", maxWidth: "100%" }}>
            {({ onLongPress }) => (
              <LongPressArea onLongPress={onLongPress} hint="Long-press for Edit">
                <ImagesRow images={images} tileSize={tileSize} threadId={threadId} localUris={localUris} register={register} onOpen={setViewing} colors={colors} />
              </LongPressArea>
            )}
          </ContextMenu>
        )}
        {images.length > 0 && (body.length > 0 || failed) && (
          <ImagesRow images={images} tileSize={tileSize} threadId={threadId} localUris={localUris} register={register} onOpen={setViewing} colors={colors} />
        )}

        {body.length > 0 && (
          <ContextMenu items={bubbleMenu(block, threadId, !failed, shareImage, pinned)} title="Your message" surface="transparent" radius={radius.lg} style={{ alignSelf: "flex-end", maxWidth: "100%" }}>
            {({ onLongPress }) => (
          <LongPressArea onLongPress={onLongPress} hint="Long-press for Edit, Copy and more">
          <View
            ref={textSurface}
            collapsable={false}
            style={{
              alignSelf: "flex-end",
              maxWidth: "100%",
              borderRadius: radius.lg,
              borderBottomEndRadius: radius.xs,
              borderCurve: "continuous",
              paddingHorizontal: 14,
              paddingVertical: 10,
              backgroundColor: bubbleFill,
              gap: 8,
            }}
          >
            {groups.map(({ inline, entries }) => (
              <View
                key={entries[0]!.index}
                collapsable={false}
                ref={(view) => {
                  for (const { index } of entries) register(index, view);
                }}
              >
                {inline ? (
                  clampable ? (
                    // Past the line budget the message clamps under a fade (#286).
                    // A hidden, unclamped copy counts the lines, so Show more
                    // appears only when text is truly cut; the full text stays
                    // in the tree for copy and screen readers.
                    <View style={{ position: "relative" }}>
                      <T
                        key={`${fontScale}:${textScale}`}
                        selectable
                        numberOfLines={shut ? USER_MESSAGE_CLAMP_LINES : undefined}
                      >
                        {runNodes}
                      </T>
                      <T
                        aria-hidden
                        accessibilityElementsHidden
                        importantForAccessibility="no-hide-descendants"
                        pointerEvents="none"
                        onTextLayout={(event) => {
                          const lines = event.nativeEvent.lines.length;
                          setMeasured((current) =>
                            current?.id === block.id && current.lines === lines
                              ? current
                              : { id: block.id, lines },
                          );
                        }}
                        style={{
                          position: "absolute",
                          top: 0,
                          start: 0,
                          end: 0,
                          opacity: 0,
                        }}
                      >
                        {runNodes}
                      </T>
                      {shut && overflowing && (
                        <LinearGradient
                          colors={[`${bubbleFill}00`, bubbleFill]}
                          pointerEvents="none"
                          style={{
                            position: "absolute",
                            start: 0,
                            end: 0,
                            bottom: 0,
                            height: lineHeight * 2,
                          }}
                        />
                      )}
                    </View>
                  ) : (
                    <T key={`${fontScale}:${textScale}`} selectable>
                      <InlineRuns
                        runs={inlineTextRuns(
                          entries.map(({ part }) => part),
                          block.message.parts,
                          palNames,
                        )}
                      />
                    </T>
                  )
                ) : (
                  <MessagePart
                    part={entries[0]!.part}
                    localUri={localUris.current.get(entries[0]!.index)}
                    owner={{ threadId }}
                    onOpenAttachment={() => setViewing(entries[0]!.index)}
                  />
                )}
              </View>
            ))}
            {clampable && !findQuery && (overflowing || expanded) && (
              <Tap
                label={expanded ? "Show less of your message" : "Show more of your message"}
                expanded={expanded}
                onPress={() => setExpandedFor(expanded ? null : block.id)}
                hitSlop={{ top: 6, bottom: 6 }}
                style={{ alignSelf: "flex-start", minHeight: 28 }}
              >
                <T variant="footnote" tone="accent" style={{ fontWeight: "500" }}>
                  {expanded ? "Show less" : "Show more"}
                </T>
              </Tap>
            )}
          </View>
          </LongPressArea>
            )}
          </ContextMenu>
        )}
        {modeLabel && (
          // The mode this turn ran in (#111), named under the bubble the way
          // the desktop footer names it. Default turns carry no mark.
          <T
            variant="caption"
            tone="accent"
            accessibilityLabel={`${modeLabel} mode`}
            style={{ alignSelf: "flex-end", marginTop: -space.xs, fontWeight: "500" }}
          >
            {modeLabel}
          </T>
        )}
        {failed?.state === "failed" && !failed.dismissed && (
          <View style={{ alignItems: "flex-end", gap: space.xs }} accessibilityLiveRegion="polite">
            <T variant="footnote" tone="negative" style={{ textAlign: "right", fontWeight: "600" }}>
              Not sent
            </T>
            <T variant="footnote" tone="negative" style={{ textAlign: "right" }}>
              {failed.error ?? "Couldn't send your message. Check the connection and try again."}
            </T>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button size="medium" role="plain" onPress={() => dismissPending(failed)}>
                Dismiss
              </Button>
              <Button size="medium" role="plain" onPress={() => editPending(failed)}>
                Edit
              </Button>
              <Button size="medium" onPress={() => void retryPending(failed)}>
                Try again
              </Button>
            </View>
          </View>
        )}
        {failed?.state === "waiting_update" && failed.updateAgent && (
          <T variant="caption" tone="muted" accessibilityLiveRegion="polite" style={{ alignSelf: "flex-end", marginTop: -space.xs }}>
            {updateWaitingLabel(failed.updateAgent)}
          </T>
        )}
        {failed?.state === "waiting" && (
          <T variant="caption" tone="muted" accessibilityLiveRegion="polite" style={{ alignSelf: "flex-end", marginTop: -space.xs }}>
            {waitingLabel(machineName(failed.machineId))}
          </T>
        )}
        {failed?.state === "sending" && (
          <T variant="caption" tone="muted" accessibilityLiveRegion="polite" style={{ alignSelf: "flex-end", marginTop: -space.xs }}>
            Sending…
          </T>
        )}
        {pending && !pending.receipt && !matching && (
          <T
            variant="caption"
            tone="muted"
            accessibilityLiveRegion="polite"
            style={{ alignSelf: "flex-end", marginTop: -space.xs }}
          >
            Sending…
          </T>
        )}
      </Animated.View>
      {attachmentPreview()}
    </>
  );
}

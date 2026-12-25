// Paging through one message's attachments without closing the preview:
// images and text files in message order, one page mounted at a time so a
// large original or file head loads only when its page arrives. Swipe or the
// header chevrons step; the header carries the file name and position, and
// the one close control. A single attachment never opens this — it keeps its
// existing preview exactly.
import { ToastHost } from "../ui/Toast";
import { DownloadButton } from "./Download";
import { useState } from "react";
import { Modal, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import {
  PAGE_SWIPE_FLICK_VELOCITY,
  PAGE_SWIPE_FLICK_X,
  PAGE_SWIPE_MIN_X,
  pageTarget,
  pagerPosition,
  positionLabel,
  previewableAttachments,
} from "../state/attachmentPager";
import type { ContentPart } from "../state/protocol";
import { IconButton, T } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";
import { AttachmentTextBody } from "./AttachmentTextPreview";
import { PdfViewerBody } from "./PdfViewer";
import { LightboxImage } from "./Lightbox";
import { imageSource, thumbnailSource } from "./MessagePart";

export function AttachmentPreviewPager({
  parts,
  initialPartIndex,
  threadId,
  localUriFor,
  onClose,
}: {
  parts: ContentPart[];
  /** The attachment that was tapped; paging starts there. */
  initialPartIndex: number;
  threadId: string;
  localUriFor: (partIndex: number) => string | undefined;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const items = previewableAttachments(parts);
  const [current, setCurrent] = useState(() => Math.max(0, pagerPosition(items, initialPartIndex)));
  const [note, setNote] = useState<string | null>(null);
  const item = items[current]!;
  const part = parts[item.partIndex]!;
  const step = (delta: number) => {
    const next = pageTarget(current, delta, items.length);
    if (next === null) return;
    setNote(null);
    setCurrent(next);
  };
  // A text page scrolls vertically, so its page swipe only activates on a
  // clear sideways travel and fails as soon as the drag turns vertical.
  const textSwipe = Gesture.Pan()
    .activeOffsetX([-PAGE_SWIPE_FLICK_X, PAGE_SWIPE_FLICK_X])
    .failOffsetY([-16, 16])
    .onEnd((event) => {
      const sideways = Math.abs(event.translationX);
      const travelled = sideways >= PAGE_SWIPE_MIN_X;
      const flicked =
        sideways >= PAGE_SWIPE_FLICK_X &&
        Math.abs(event.velocityX) >= PAGE_SWIPE_FLICK_VELOCITY &&
        Math.sign(event.velocityX) === Math.sign(event.translationX);
      if (travelled || flicked) scheduleOnRN(step, event.translationX < 0 ? 1 : -1);
    });
  const position = positionLabel(current, items.length);
  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
      supportedOrientations={["portrait", "landscape-left", "landscape-right", "portrait-upside-down"]}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View
          accessibilityViewIsModal
          style={{
            flex: 1,
            backgroundColor: colors.background,
            paddingTop: insets.top + space.sm,
            paddingBottom: insets.bottom + space.md,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              paddingHorizontal: space.sm,
              paddingBottom: space.sm,
            }}
          >
            <IconButton
              name="chevron.left"
              label="Previous attachment"
              disabled={current === 0}
              onPress={() => step(-1)}
            />
            <View style={{ flex: 1, gap: 2 }} accessibilityLiveRegion="polite">
              <T variant="headline" numberOfLines={1}>
                {item.name}
              </T>
              <T variant="footnote" tone="secondary" numberOfLines={1}>
                {[position, note].filter(Boolean).join(" · ")}
              </T>
            </View>
            <IconButton
              name="chevron.right"
              label="Next attachment"
              disabled={current === items.length - 1}
              onPress={() => step(1)}
            />
            {part.type === "attachment" ? (
              <DownloadButton name={part.name} assetId={part.asset_id} owner={{ threadId }} />
            ) : part.type === "media" && item.kind === "pdf" ? (
              <DownloadButton name={item.name} assetId={part.media.hash} owner={{ threadId }} />
            ) : (
              <DownloadButton name={item.name} image={imageSource(part, localUriFor(item.partIndex), { threadId })} />
            )}
            <IconButton name="xmark" label="Close preview" onPress={onClose} />
          </View>
          {item.kind === "image" ? (
            <View style={{ flex: 1, position: "relative" }}>
              <LightboxImage
                key={item.partIndex}
                source={imageSource(part, localUriFor(item.partIndex), { threadId })}
                thumbnailSource={thumbnailSource(part, { threadId })}
                label={item.name}
                onClose={onClose}
                onPageSwipe={step}
                canPagePrevious={current > 0}
                canPageNext={current < items.length - 1}
              />
            </View>
          ) : item.kind === "pdf" && (part.type === "attachment" || part.type === "media") ? (
            <PdfViewerBody
              key={item.partIndex}
              threadId={threadId}
              assetId={part.type === "attachment" ? part.asset_id : part.media.hash}
              name={item.name}
              owner={{ threadId }}
            />
          ) : part.type === "attachment" ? (
            <GestureDetector gesture={textSwipe}>
              <View style={{ flex: 1 }}>
                <AttachmentTextBody
                  key={item.partIndex}
                  assetId={part.asset_id}
                  owner={{ threadId }}
                  onNote={setNote}
                />
              </View>
            </GestureDetector>
          ) : null}
        </View>
        <ToastHost />
      </GestureHandlerRootView>
    </Modal>
  );
}

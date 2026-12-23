// A full-screen image viewer for attached and agent images: pinch to zoom (about the fingers),
// drag when zoomed, double-tap to toggle 2.5× toward the tapped point, flick down to close at 1×. Release carries the
// finger's velocity; scale past the limits rubber-bands and recoils (liquid-gooey weight).
// Inside a message's attachment pager a sideways swipe at 1× pages instead; zoomed, the same
// drag pans and never pages.
import { ToastHost } from "../ui/Toast";
import { DownloadButton } from "./Download";
import { Modal, View, useWindowDimensions, type ImageSourcePropType } from "react-native";
import { useState } from "react";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { DURATION, RECOIL, SHEET, withMomentum } from "../components/liquid/motion";
import {
  PAGE_MAX_SCALE,
  PAGE_SWIPE_FLICK_VELOCITY,
  PAGE_SWIPE_FLICK_X,
  PAGE_SWIPE_MIN_X,
} from "../state/attachmentPager";
import { clampPanOffset, containedImageSize, doubleTapZoom, type Size } from "../state/imageZoom";
import { Button, IconButton, T } from "../ui/primitives";
import { Busy } from "../ui/Busy";
import { useTheme } from "../ui/theme";
import { AuthedImage } from "../ui/AuthedImage";

const MAX_SCALE = 5;

/** The zoomable image itself, without a modal or header: the single-image Lightbox and the attachment pager each frame it. */
export function LightboxImage({
  source,
  thumbnailSource,
  label,
  onClose,
  onPageSwipe,
  canPagePrevious = false,
  canPageNext = false,
}: {
  source: ImageSourcePropType | undefined;
  /** The thumbnail already shown behind the preview; it stays visible (and the preview stays openable from it) while the original loads or fails. */
  thumbnailSource?: ImageSourcePropType | undefined;
  label: string;
  onClose: () => void;
  /** Paging through a message's attachments: a sideways swipe at fit scale steps -1 or 1. Absent, the viewer is single, as before. */
  onPageSwipe?: (step: -1 | 1) => void;
  canPagePrevious?: boolean;
  canPageNext?: boolean;
}) {
  // The original's fetch state (#395): first load keeps its fetching state;
  // a failure with a thumbnail already shown offers retry in place, busy
  // against double-taps, instead of a blank preview.
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  // The image's natural size, from whichever of thumbnail or original
  // loads first (the original overwrites). Zoom and pan limits follow the
  // contained rect it implies, not the window.
  const [natural, setNatural] = useState<Size | null>(null);
  const noteNatural = (event: { nativeEvent: { source?: Size } }) => {
    const size = event.nativeEvent.source;
    if (size && size.width > 0 && size.height > 0) setNatural(size);
  };
  const retrying = attempt > 0 && !loaded && !failed;
  const retry = () => {
    if (retrying) return;
    setFailed(false);
    setLoaded(false);
    setAttempt((n) => n + 1);
  };
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const scale = useSharedValue(1);
  const startScale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const dismiss = useSharedValue(0);
  // The gesture view's own size: the pager frames it below a header, so it
  // is not always the window. Layout fills these in before any gesture.
  const viewWidth = useSharedValue(width);
  const viewHeight = useSharedValue(height);
  const reduced = useReducedMotion();
  const paging = !!onPageSwipe;
  const contained = () => {
    "worklet";
    return containedImageSize(natural, { width: viewWidth.value, height: viewHeight.value });
  };
  const settle = (s: number, targetX?: number, targetY?: number) => {
    "worklet";
    const clamped = Math.min(MAX_SCALE, Math.max(1, s));
    const offset = clampPanOffset(
      { x: targetX ?? x.value, y: targetY ?? y.value },
      contained(),
      { width: viewWidth.value, height: viewHeight.value },
      clamped,
    );
    if (reduced) {
      scale.value = clamped;
      x.value = offset.x;
      y.value = offset.y;
    } else {
      scale.value = withSpring(clamped, RECOIL);
      x.value = withSpring(offset.x, RECOIL);
      y.value = withSpring(offset.y, RECOIL);
    }
  };
  const pinch = Gesture.Pinch()
    .onStart(() => {
      startScale.value = scale.value;
    })
    .onUpdate((event) => {
      const next = startScale.value * event.scale;
      // Past the limits the image follows at a third of the finger: it has weight.
      scale.value = next < 1 ? 1 - (1 - next) / 3 : next > MAX_SCALE ? MAX_SCALE + (next - MAX_SCALE) / 3 : next;
    })
    .onEnd(() => settle(scale.value));
  const pan = Gesture.Pan()
    .averageTouches(true)
    .onStart(() => {
      startX.value = x.value;
      startY.value = y.value;
    })
    .onUpdate((event) => {
      if (scale.value > PAGE_MAX_SCALE) {
        // Panning stops at the image's own edges, so no blank margin opens
        // on a side the zoomed image should cover.
        const offset = clampPanOffset(
          { x: startX.value + event.translationX, y: startY.value + event.translationY },
          contained(),
          { width: viewWidth.value, height: viewHeight.value },
          scale.value,
        );
        x.value = offset.x;
        y.value = offset.y;
      } else if (paging && Math.abs(event.translationX) > Math.abs(event.translationY)) {
        // Sideways at fit scale is a page drag. Toward an end with no page it
        // rubber-bands at a third, like the zoom limits.
        const hasPage = event.translationX < 0 ? canPageNext : canPagePrevious;
        x.value = hasPage ? event.translationX : event.translationX / 3;
        dismiss.value = 0;
      } else {
        x.value = 0;
        dismiss.value = Math.max(0, event.translationY);
      }
    })
    .onEnd((event) => {
      if (scale.value > PAGE_MAX_SCALE) {
        const offset = clampPanOffset(
          { x: x.value + event.velocityX * 0.15, y: y.value + event.velocityY * 0.15 },
          contained(),
          { width: viewWidth.value, height: viewHeight.value },
          scale.value,
        );
        x.value = withSpring(offset.x, withMomentum(RECOIL, event.velocityX));
        y.value = withSpring(offset.y, withMomentum(RECOIL, event.velocityY));
        return;
      }
      // The same rule `swipePageStep` tests, with its constants: a clear
      // sideways travel or flick pages, anything else settles back.
      const sideways = Math.abs(event.translationX);
      const travelled = sideways >= PAGE_SWIPE_MIN_X;
      const flicked =
        sideways >= PAGE_SWIPE_FLICK_X &&
        Math.abs(event.velocityX) >= PAGE_SWIPE_FLICK_VELOCITY &&
        Math.sign(event.velocityX) === Math.sign(event.translationX);
      const step =
        paging && sideways > Math.abs(event.translationY) && (travelled || flicked)
          ? event.translationX < 0
            ? 1
            : -1
          : 0;
      if (step !== 0 && onPageSwipe && (step === 1 ? canPageNext : canPagePrevious)) {
        x.value = 0;
        dismiss.value = 0;
        scheduleOnRN(onPageSwipe, step as -1 | 1);
      } else if (dismiss.value > 120 || event.velocityY > 900) {
        dismiss.value = withTiming(height, { duration: DURATION.exit }, () => scheduleOnRN(onClose));
      } else {
        x.value = withSpring(0, withMomentum(SHEET, event.velocityX));
        dismiss.value = withSpring(0, withMomentum(SHEET, event.velocityY));
      }
    });
  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd((event) => {
      if (scale.value > PAGE_MAX_SCALE) {
        settle(1, 0, 0);
        return;
      }
      const zoomed = doubleTapZoom({
        tap: { x: event.x, y: event.y },
        view: { width: viewWidth.value, height: viewHeight.value },
        contained: contained(),
        scale: scale.value,
        offset: { x: x.value, y: y.value },
        targetScale: 2.5,
      });
      settle(zoomed.scale, zoomed.x, zoomed.y);
    });
  const gestures = Gesture.Simultaneous(pinch, pan, doubleTap);
  const imageStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value + dismiss.value }, { scale: scale.value }],
  }));
  const backdropStyle = useAnimatedStyle(() => ({ opacity: 1 - Math.min(0.6, dismiss.value / 400) }));
  return (
    <>
      <Animated.View style={[{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.background }, backdropStyle]} />
      <GestureDetector gesture={gestures}>
        <Animated.View
          style={[{ flex: 1 }, imageStyle]}
          onLayout={(event) => {
            viewWidth.value = event.nativeEvent.layout.width;
            viewHeight.value = event.nativeEvent.layout.height;
          }}
        >
          {thumbnailSource && !loaded && (
            <AuthedImage source={thumbnailSource} accessibilityLabel={label} resizeMode="contain" fadeDuration={0} onLoad={noteNatural} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }} />
          )}
          <AuthedImage
            key={attempt}
            source={source}
            accessibilityLabel={label}
            resizeMode="contain"
            fadeDuration={0}
            style={{ flex: 1, width: "100%", opacity: loaded ? 1 : 0 }}
            onLoad={(event) => {
              noteNatural(event);
              setLoaded(true);
            }}
            onError={() => setFailed(true)}
          />
          {!loaded && !failed && !thumbnailSource && (
            <View pointerEvents="none" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", gap: 8 }}>
              <Busy accessibilityLabel="Loading image" />
              <T variant="footnote" tone="secondary">Loading image…</T>
            </View>
          )}
          {(failed || retrying) && (
            <View style={{ position: "absolute", left: 0, right: 0, bottom: insets.bottom + 32, alignItems: "center", gap: 8 }}>
              <T variant="footnote" tone="secondary">{retrying ? "Loading the full image…" : "The full image couldn't load."}</T>
              <Button size="medium" busy={retrying} disabled={retrying} onPress={retry}>
                Try again
              </Button>
            </View>
          )}
        </Animated.View>
      </GestureDetector>
    </>
  );
}

export function Lightbox({
  source,
  thumbnailSource,
  label,
  onClose,
}: {
  source: ImageSourcePropType | undefined;
  thumbnailSource?: ImageSourcePropType | undefined;
  label: string;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View style={{ flex: 1 }} accessibilityViewIsModal>
          <LightboxImage source={source} thumbnailSource={thumbnailSource} label={label} onClose={onClose} />
          <View style={{ position: "absolute", top: insets.top + 8, right: 16, flexDirection: "row" }}>
            <DownloadButton image={source} name={label} />
            <IconButton name="xmark" label="Close image" onPress={onClose} />
          </View>
        </View>
        <ToastHost />
      </GestureHandlerRootView>
    </Modal>
  );
}

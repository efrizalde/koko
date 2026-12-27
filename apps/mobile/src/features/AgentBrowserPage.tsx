// The page in an agent's browser as a picture that follows it. Two fingers zoom and move it. While the user
// drives, a tap presses, a swipe scrolls the page and holding first drags.
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, PixelRatio, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { pictureEdge } from "../../../../packages/koko-client/src/browserLive";
import { browserHands, useBrowserPicture, useFollowBrowser } from "../state/agentBrowser";
import { fitPage, heldZoom, NO_ZOOM, touchOnPage, zoomAt, type Zoom } from "../state/agentBrowserModel";
import type { BrowserInput, BrowserPicture, BrowserView } from "../state/protocol";
import { haptics } from "../ui/haptics";

type Size = { width: number; height: number };

export function AgentBrowserPage({ threadId, view, on, driving }: { threadId: string; view: BrowserView; on: boolean; driving: boolean }) {
  const [slot, setSlot] = useState<Size | null>(null);
  return (
    <View
      style={{ flex: 1, overflow: "hidden" }}
      onLayout={({ nativeEvent: { layout } }) => setSlot({ width: layout.width, height: layout.height })}
    >
      {slot && slot.width > 0 && slot.height > 0 ? <Surface threadId={threadId} view={view} on={on} driving={driving} slot={slot} /> : null}
    </View>
  );
}

function Surface({ threadId, view, on, driving, slot }: { threadId: string; view: BrowserView; on: boolean; driving: boolean; slot: Size }) {
  const fit = useMemo(() => fitPage(slot, view), [slot, view.width, view.height]);
  const zoom = useSharedValue<Zoom>(NO_ZOOM);
  const start = useSharedValue<Zoom>(NO_ZOOM);
  // Sharper pictures once the page is enlarged.
  const [scale, setScale] = useState(1);
  useFollowBrowser(threadId, on, pictureEdge(Math.max(fit.width, fit.height) * PixelRatio.get() * Math.min(scale, 2)));
  useEffect(() => {
    zoom.set(heldZoom(zoom.get(), fit, slot));
  }, [fit, slot, zoom]);

  const gesture = useMemo(() => {
    const send = (event: BrowserInput) => browserHands(threadId).push(event);
    const place = (x: number, y: number) => touchOnPage(x, y, zoom.get(), fit);
    const pinch = Gesture.Pinch()
      .onStart(() => {
        start.set(zoom.get());
      })
      .onUpdate((event) => {
        zoom.set(zoomAt(start.get(), event.scale, event.focalX, event.focalY, fit, slot));
      })
      .onEnd(() => {
        scheduleOnRN(setScale, zoom.get().scale);
      });
    const move = Gesture.Pan()
      .minPointers(driving ? 2 : 1)
      .onChange((event) => {
        const now = zoom.get();
        zoom.set(heldZoom({ scale: now.scale, x: now.x + event.changeX, y: now.y + event.changeY }, fit, slot));
      });
    if (!driving) return Gesture.Simultaneous(pinch, move);
    const scroll = Gesture.Pan()
      .maxPointers(1)
      .runOnJS(true)
      .onChange((event) => {
        const at = place(event.x, event.y);
        const step = view.width / Math.max(1, fit.width * zoom.get().scale);
        if (at) send({ type: "wheel", ...at, dx: -event.changeX * step, dy: -event.changeY * step });
      });
    let held: { x: number; y: number } | null = null;
    const drag = Gesture.Pan()
      .maxPointers(1)
      .activateAfterLongPress(350)
      .runOnJS(true)
      .onStart((event) => {
        held = place(event.x, event.y);
        if (!held) return;
        haptics.threshold();
        send({ type: "pointer", phase: "down", ...held });
      })
      .onChange((event) => {
        const at = place(event.x, event.y);
        if (!held || !at) return;
        held = at;
        send({ type: "pointer", phase: "move", ...at });
      })
      .onFinalize(() => {
        if (held) send({ type: "pointer", phase: "up", ...held });
        held = null;
      });
    const tap = Gesture.Tap()
      .maxDuration(300)
      .runOnJS(true)
      .onEnd((event, done) => {
        const at = done ? place(event.x, event.y) : null;
        if (!at) return;
        send({ type: "pointer", phase: "move", ...at });
        send({ type: "pointer", phase: "down", ...at });
        send({ type: "pointer", phase: "up", ...at });
      });
    return Gesture.Simultaneous(pinch, move, Gesture.Race(drag, scroll, tap));
  }, [threadId, driving, fit, slot, view.width, zoom, start]);

  const enlarged = useAnimatedStyle(() => {
    const { scale, x, y } = zoom.get();
    return { transform: [{ translateX: x }, { translateY: y }, { scale }] };
  });
  const tab = view.tabs.find((item) => item.id === view.active);
  const point = !driving && view.point ? view.point : null;
  return (
    <GestureDetector gesture={gesture}>
      <View style={StyleSheet.absoluteFill} accessible accessibilityRole="image" accessibilityLabel={`The agent's browser${tab?.title ? `: ${tab.title}` : ""}`}>
        <Animated.View style={[{ width: slot.width, height: slot.height, transformOrigin: "0 0" }, enlarged]}>
          <View style={{ position: "absolute", left: fit.x, top: fit.y, width: fit.width, height: fit.height, backgroundColor: "#FFFFFF", overflow: "hidden" }}>
            <Picture threadId={threadId} />
            {point ? (
              <View
                style={{
                  position: "absolute",
                  left: `${point[0] * 100}%`,
                  top: `${point[1] * 100}%`,
                  marginLeft: -7,
                  marginTop: -7,
                  width: 14,
                  height: 14,
                  borderRadius: 7,
                  borderWidth: 2,
                  borderColor: "#FFFFFF",
                  backgroundColor: "rgba(40,110,245,0.6)",
                }}
              />
            ) : null}
          </View>
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

/** The newest picture. The one before stays under it until it is drawn, so the page never blinks. */
function Picture({ threadId }: { threadId: string }) {
  const picture = useBrowserPicture(threadId);
  const [shown, setShown] = useState<BrowserPicture | null>(null);
  const [next, setNext] = useState<BrowserPicture | null>(null);
  const latest = useRef(picture);
  latest.current = picture;
  const drawing = !!next && next.seq !== shown?.seq;
  // One at a time: whatever arrives while a picture is being drawn is overtaken by the last of them.
  useEffect(() => {
    if (picture && !drawing && picture.seq !== shown?.seq) setNext(picture);
  }, [picture, drawing, shown]);
  const done = (drawn: BrowserPicture) => {
    setShown(drawn);
    if (latest.current && latest.current.seq !== drawn.seq) setNext(latest.current);
  };
  return (
    <>
      {[shown, drawing ? next : null].map((item) =>
        item ? (
          <Image
            key={item.seq}
            source={{ uri: `data:${item.media_type};base64,${item.data}` }}
            fadeDuration={0}
            resizeMode="contain"
            onLoad={() => done(item)}
            onError={() => done(item)}
            style={StyleSheet.absoluteFill}
          />
        ) : null,
      )}
    </>
  );
}

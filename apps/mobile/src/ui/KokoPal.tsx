import { memo, useEffect, useMemo, useState } from "react";
import { AppState, PixelRatio, View } from "react-native";
import { useIsFocused } from "expo-router";
import Animated, { cancelAnimation, Easing, useAnimatedProps, useDerivedValue, useReducedMotion, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { T } from "./primitives";
import { useTheme } from "./theme";
import { inks, lastFrame, pixelFrame } from "./palPixels";

type Mood = "welcome" | "pair" | "empty" | "offline";

const AnimatedPath = Animated.createAnimatedComponent(Path);

function PixelLayer({ frames, index, fill, detail }: {
  frames: string[]; index: SharedValue<number>; fill: string; detail: boolean;
}) {
  const props = useAnimatedProps(() => ({
    d: frames[index.value] ?? frames[0],
    fillOpacity: detail ? Math.max(0, Math.min(1, (index.value / lastFrame - 0.6) * 3)) : 1,
  }));
  return <AnimatedPath fill={fill} animatedProps={props} />;
}

export const KokoPal = memo(function KokoPal({ mood, size = 180 }: { mood: Mood; size?: number }) {
  const { dark } = useTheme();
  const focused = useIsFocused();
  const reduced = useReducedMotion();
  const lime = dark ? "#BFF570" : "#81C832";
  const [active, setActive] = useState(AppState.currentState === "active");

  const animate = focused && active && !reduced && size >= 80;
  const progress = useSharedValue(0);
  const index = useDerivedValue(() => Math.round(progress.value));
  const offline = mood === "offline";
  const layers = useMemo(() => {
    const seed = Math.floor(Math.random() * 256);
    const frames = Array.from({ length: animate ? lastFrame + 1 : 1 }, (_, i) =>
      pixelFrame(animate ? i : lastFrame, offline, seed));
    return [...inks].map((_, layer) => frames.map(frame => frame[layer]));
  }, [animate, offline]);
  const palette = [lime, "#17281F", "#BFF570", "#88BD49", "#FFAB94",
    dark ? "#72E3BB" : "#087E61", dark ? "#324353" : "#DFE7F0"];
  const density = PixelRatio.get();
  const cell = Math.max(1, Math.round(size * density / 36)) / density;
  useEffect(() => {
    if (!focused || reduced || size < 80) return;
    setActive(AppState.currentState === "active");
    const subscription = AppState.addEventListener("change", state => setActive(state === "active"));
    return () => subscription.remove();
  }, [focused, reduced, size]);
  useEffect(() => {
    if (!animate) return;
    let timer: ReturnType<typeof setTimeout>;
    progress.value = 0;
    function transition(toValue: number) {
      const duration = 1450;
      progress.value = withTiming(toValue * lastFrame, { duration, easing: Easing.linear });
      timer = setTimeout(() => transition(1 - toValue), duration + 8000 + Math.random() * 7000);
    }
    timer = setTimeout(() => transition(1), 350);
    return () => {
      clearTimeout(timer);
      cancelAnimation(progress);
    };
  }, [animate, progress]);
  return (
    <View pointerEvents="none" style={{ width: size, height: size * 5 / 6,
      alignItems: "center", justifyContent: "center" }}>
      <Svg width={36 * cell} height={30 * cell} viewBox="0 0 216 180" accessible={false}>
        {layers.map((frames, i) => animate
          ? <PixelLayer detail={"ipas".includes(inks[i])} key={i} frames={frames} index={index} fill={palette[i]} />
          : <Path key={i} d={frames[0]} fill={palette[i]} />)}
      </Svg>
    </View>
  );
});

const copy = {
  welcome: [
    "Hey, you’re new here!",
    "Connect your computer to send tasks and follow your agents from your phone.",
  ],
  empty: ["It’s quiet in here.", "Ask Koko a question or give it a task. You’ll see the conversation here."],
  offline: ["Anyone home?", "Your computer is offline. Open Koko there to reconnect and sync your threads."],
  pair: ["Let’s pair up.", "On your computer, open Koko’s environment menu and create a pairing invitation."],
};

export function PalMessage({ mood }: { mood: Mood }) {
  const [title, detail] = copy[mood];
  return (
    <View style={{ alignItems: "center", gap: 12 }}>
      <KokoPal mood={mood} size={mood === "pair" ? 132 : 180} />
      <T
        accessibilityRole="header"
        style={{ textAlign: "center", fontSize: 28, lineHeight: 34, letterSpacing: -0.85, fontWeight: "700" }}
      >
        {title}
      </T>
      <T tone="secondary" style={{ maxWidth: 320, textAlign: "center", fontSize: 16, lineHeight: 22 }}>
        {detail}
      </T>
    </View>
  );
}

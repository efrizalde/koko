import { memo, useEffect, useMemo, useState } from "react";
import { Animated, AppState, Easing, StyleSheet, View } from "react-native";
import { useIsFocused } from "expo-router";
import { useReducedMotion } from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { T } from "./primitives";
import { useTheme } from "./theme";
import { brandPath } from "./Brand";

type Mood = "welcome" | "pair" | "empty" | "offline";

function Television({ mood }: { mood: Mood }) {
  const { dark } = useTheme();
  const ink = "#17281F";
  const lime = "#BFF570";
  return (
    <Svg width="100%" height="100%" viewBox="0 0 36 30" accessible={false}>
      <Path fill={dark ? "#324353" : "#DFE7F0"} d="M5 26h26v1H5z" />
      <Path fill={ink} d="M9 7h18v1h1v1h1v13h-1v1h-1v1H9v-1H8v-1H7V9h1V8h1zM11 24h4v2h-4zM21 24h4v2h-4z" />
      <Path fill={lime} d="M10 8h16v1h1v1h1v11h-1v1h-1v1H10v-1H9v-1H8V10h1V9h1zM17 8V4h-3V3h-1V1h3v1h2v2h1V3h3V2h2v3h-6v3z" />
      <Path fill="#88BD49" d="M10 22h16v1H10zM11 24h3v2h-3zM21 24h3v2h-3zM17 5h1v3h-1z" />
      <Path fill={ink} d="M11 10h14v1h1v8h-1v1H11v-1h-1v-8h1z" />
      {mood === "offline" ? (
        <Path fill={lime} d="M12 15h4v1h-4zM20 15h4v1h-4zM17 18h2v1h-2z" />
      ) : (
        <Path fill={lime} d="M13 13h2v3h-2zM21 13h2v3h-2zM16 16h1v1h2v-1h1v1h-1v1h-2v-1h-1z" />
      )}
      <Path fill="#FFAB94" d="M11 16h2v1h-2zM23 16h2v1h-2z" />
      <Path fill={dark ? "#72E3BB" : "#087E61"} d="M2 10h1v1h1v1H3v1H2v-1H1v-1h1zM32 4h1v1h1v1h-1v1h-1V6h-1V5h1z" />
    </Svg>
  );
}

// Tiny vector glyphs keep the strokes aligned on phones with different fonts.
const glyphs = {
  "+": "M-3 0H3M0 -3V3",
  "/": "M-2 3L2 -3",
  "=": "M-3 -1.6H3M-3 1.6H3",
  "<": "M2 -3L-2 0 2 3",
  ">": "M-2 -3L2 0 -2 3",
  ":": "M0 -2v.2M0 2v.2",
  "#": "M-1 -3L-2 3M2 -3L1 3M-3 -1H3M-3 1H3",
};

// Each stroke of the double K travels to a matching part of the TV.
const trails: [number, number, number, number, string][] = [
  [28, 17, 22, 34, "+:=/"],
  [28, 57, 24, 58, "<:+="],
  [36, 42, 40, 27, "/#+"],
  [36, 58, 40, 82, ">#="],
  [60, 17, 56, 10, "/+"],
  [60, 37, 43, 50, "#:"],
  [60, 63, 73, 50, "+:"],
  [60, 83, 49, 81, "="],
  [68, 42, 73, 26, "/+"],
  [68, 58, 74, 82, ">="],
  [84, 25, 95, 32, "/+"],
  [84, 75, 97, 72, "#:"],
];

function GlyphTrail({ trail, progress, color, size }: {
  trail: typeof trails[number]; progress: Animated.Value; color: string; size: number;
}) {
  const [x, y, endX, endY, symbols] = trail;
  const start = (x - 28) / 400;
  const move = (distance: number) => progress.interpolate({
    inputRange: [start, start + 0.86], outputRange: [0, distance * size / 120], extrapolate: "clamp",
  });
  const opacity = progress.interpolate({
    inputRange: [start, start + 0.24, start + 0.52, start + 0.86], outputRange: [0, 1, 1, 0],
  });
  const d = [...symbols].map((symbol, i) => {
    const vertical = x === 28 || x === 60;
    const dx = vertical ? 0 : i * 8;
    const dy = i * (vertical || y > 50 ? 8 : -8);
    return { dx, dy, path: glyphs[symbol as keyof typeof glyphs] };
  });
  return (
    <Animated.View style={{ ...StyleSheet.absoluteFill, opacity,
      transform: [{ translateX: move(endX - x) }, { translateY: move(endY - y) }] }}>
      <Svg width="100%" height="100%" viewBox="0 0 120 100" accessible={false}>
        {d.map(({ dx, dy, path }, i) => (
          <Path key={i} transform={`translate(${x + dx} ${y + dy})`} d={path}
            stroke={color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" fill="none" />
        ))}
      </Svg>
    </Animated.View>
  );
}

export const KokoPal = memo(function KokoPal({ mood, size = 180 }: { mood: Mood; size?: number }) {
  const { dark } = useTheme();
  const focused = useIsFocused();
  const reduced = useReducedMotion();
  const lime = dark ? "#BFF570" : "#81C832";
  const [active, setActive] = useState(AppState.currentState === "active");
  const [pattern, setPattern] = useState(trails);
  const animate = focused && active && !reduced && size >= 80;
  const progress = useMemo(() => new Animated.Value(0), []);
  useEffect(() => {
    if (!focused || reduced || size < 80) return;
    setActive(AppState.currentState === "active");
    const subscription = AppState.addEventListener("change", state => setActive(state === "active"));
    return () => subscription.remove();
  }, [focused, reduced, size]);
  useEffect(() => {
    if (!animate) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let motion: Animated.CompositeAnimation;
    progress.setValue(0);
    function transition(toValue: number) {
      // Swap glyphs only at the invisible endpoints. Keep the silhouettes fixed.
      const alphabet = Object.keys(glyphs);
      setPattern(trails.map(([x, y, endX, endY, symbols]) => [
        x, y, endX, endY,
        [...symbols].map(() => alphabet[Math.floor(Math.random() * alphabet.length)]).join(""),
      ]));
      motion = Animated.timing(progress, {
        toValue, duration: 1100, easing: Easing.inOut(Easing.sin),
        useNativeDriver: true, isInteraction: false,
      });
      motion.start(({ finished }) => {
        if (finished && !stopped) {
          timer = setTimeout(() => transition(1 - toValue), 8000 + Math.random() * 7000);
        }
      });
    }
    timer = setTimeout(() => transition(1), 350);
    return () => {
      stopped = true;
      clearTimeout(timer);
      motion?.stop();
    };
  }, [animate, progress]);
  const fade = (inputRange: number[], outputRange: number[]) =>
    progress.interpolate({ inputRange, outputRange, extrapolate: "clamp" });
  return (
    <View pointerEvents="none" style={{ width: size, height: size * 5 / 6 }}>
      {animate && (
        <>
          <Animated.View style={{ ...StyleSheet.absoluteFill, opacity: fade([0, 0.34], [1, 0]) }}>
            <Svg width="100%" height="100%" viewBox="0 10 120 100" accessible={false}>
              <Path d={brandPath} stroke={lime} strokeLinecap="round" strokeLinejoin="round" strokeWidth={9} fill="none" />
            </Svg>
          </Animated.View>
          {pattern.map((trail, i) => (
            <GlyphTrail key={i} trail={trail} progress={progress} size={size} color={lime} />
          ))}
        </>
      )}
      <Animated.View style={{ flex: 1, opacity: animate ? fade([0.58, 0.98], [0, 1]) : 1,
        transform: [{ scale: animate ? fade([0.55, 0.92, 1], [0.89, 1.025, 1]) : 1 }] }}>
        <Television mood={mood} />
      </Animated.View>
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

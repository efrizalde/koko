import { View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { T } from "./primitives";
import { useTheme } from "./theme";

type Mood = "welcome" | "pair" | "empty" | "offline";

// A 36 × 30 pixel grid, shared by first run, the pairing sheet and Home.
export function KokoPal({ mood, size = 180 }: { mood: Mood; size?: number }) {
  const { dark, colors } = useTheme();
  const lime = "#BFF570";
  const shade = "#88BD49";
  const screen = "#17281F";
  const green = dark ? "#72E3BB" : "#087E61";
  return (
    <Svg accessible={false} width={size} height={(size * 5) / 6} viewBox="0 0 36 30">
      <Path fill={dark ? "#263442" : "#DFE7F0"} d="M5 26h26v1H5z" />
      {mood === "empty" && <Path fill={green} d="M17 8V5h-3V4h-1V2h3v1h1v1h1V3h2V2h3v2h-1v1h-4v3z" />}
      {mood === "welcome" && (
        <Path fill={dark ? lime : shade} d="M28 16h3v-1h-1v-5h1v1h2v-1h1v5h-1v2h-1v1h-4zM5 16h2v4H5z" />
      )}
      <Path
        fill={dark ? "#101419" : "#32482C"}
        d="M7 9h1V8h1V7h18v1h1v1h1v13h-1v1h-1v1h-2v2h-4v-2h-6v2h-4v-2H9v-1H8v-1H7z"
      />
      <Path fill={shade} d="M11 23h3v2h-3zM21 23h3v2h-3zM9 20h18v3H9z" />
      <Path fill={lime} d="M8 10h1V9h1V8h16v1h1v1h1v11h-2v1H10v-1H8z" />
      <Path fill="#E6FFB9" d="M10 9h8v1h-8z" />
      <Path fill={screen} d="M10 11h1v-1h14v1h1v8h-1v1H11v-1h-1z" />
      {mood === "offline" ? (
        <>
          <Path fill={lime} d="M12 15h4v1h-4zM20 15h4v1h-4z" />
          <Path fill={colors.secondary} d="M28 6h3v1h-1v1h1v1h-3V8h1V7h-1zM32 1h3v1h-1v1h1v1h-3V3h1V2h-1z" />
        </>
      ) : (
        <>
          <Path fill={green} d="M2 10h1v1h1v1H3v1H2v-1H1v-1h1zM32 4h1v1h1v1h-1v1h-1V6h-1V5h1z" />
          <Path fill={lime} d="M13 13h2v3h-2zM21 13h2v3h-2zM16 16h1v1h-1zM17 17h2v1h-2zM19 16h1v1h-1z" />
          <Path fill="#FFAB94" d="M11 16h2v1h-2zM23 16h2v1h-2z" />
        </>
      )}
      {mood === "pair" && (
        <>
          <Path fill="white" d="M24 15h10v10H24z" />
          <Path
            fill={screen}
            fillRule="evenodd"
            d="M25 16h3v3h-3zM26 17h1v1h-1zM30 16h3v3h-3zM31 17h1v1h-1zM25 21h3v3h-3zM26 22h1v1h-1zM30 20h1v1h-1zM31 21h2v1h-2zM32 23h1v1h-1zM29 23h1v1h-1z"
          />
        </>
      )}
    </Svg>
  );
}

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

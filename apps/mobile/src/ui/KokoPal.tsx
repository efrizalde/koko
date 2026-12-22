import { useMemo } from "react";
import { PixelRatio, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { T } from "./primitives";

type Mood = "welcome" | "pair" | "empty" | "offline";

// Each letter is one pixel. Merge horizontal runs by colour so the native
// SVG renderer draws at most three paths per pose.
const palette: Record<string, string> = {
  k: "#20313A",
  l: "#B9F562",
  w: "#FFF9E9",
};

// Lime bob, crossed clips and an oversized zip-up hoodie.
const portrait = [
  "..................kkkk..........",
  "................kkllllk.........",
  "...............kllkkkk..........",
  "..............kllk..............",
  "..........kkkkkllkkkkk..........",
  ".......kkklllllwwlllllkkk.......",
  ".....kkllllwwwwwwwwwlllllkk.....",
  "....kllllwwwwllllllwwwllllkk....",
  "...kllllwwllllllllllllwllllkk...",
  "..klllllllllllllllllllllllllkk..",
  "..klllllllllllllllllllllllllkk..",
  ".klllllllllllllllllllllllllllkk.",
  ".kllwwlllwwlllwllllwwlllwwlllkk.",
  ".klwwlwlwwlllwwllwlwwwlwlwwllkk.",
  "kllllllllllllllllllllllllllllkkk",
  "klllllllllllllllllllllllkllllkkk",
  "kllllllllllllkllllllllllkklllkkk",
  "kllllllllllkkwklllllkllllklllkkk",
  "klllllllkkkwwwkkllkkwlkklklllkkk",
  "kllllllkwwwwwwwwkkwwwwwkkklllkkk",
  "klllllkwwwwwwwwwwwwwwwwwwklllkkk",
  "klllllkwwwwwwwwwwwwwwwwwwklllkkk",
  "kkllllkwwwwwwwwwwwwwwwwwwklllkkk",
  "kkllllkwwwwwwwwwwwwwwwwwwklllkkk",
  "kkllllkwwwwwwwwwwwwwwwwwwklllkkk",
  "kkllllklwwwwwwwwwwwwwwwwlklllkkk",
  ".kkllllklwwwwwwwwwwwwwwlkllllkk.",
  "kkkllllkkllwwwwwwwwwwllkkllllkkk",
  "kkkklklkkkkllwwwwwwllkkkklklkkkk",
  "..kkkkkkkllkkkkkkkkkkllkkkkkkk..",
  "....kk.kwllllkllllkllllwk.kk....",
  "......kwllklllkkkklllkllwk......",
  ".....kwlllkklllkklllkklllwk.....",
  ".....klllkklkllllllklkklllk.....",
  "....kllllkkkwkkkkkkwkkkllllk....",
  "....klllkkkkwkkllkkwkkkklllk....",
  "....kkllkkkkkkkkkkkkkkkkllkk....",
  ".....kkkkkkkkkkkkkkkkkkkkkk.....",
];

const openEyes = [
  "kkkkk", ".kwkk", ".kkkk", ".kklk", ".kwlk", "..kk.",
];
const closedEyes = ["k...k", ".kkk."];
const smileEyes = ["..kk.", ".k..k", "k...."];
const sparkle = ["..l..", "..l..", "llwll", "..l..", "..l.."];

function portraitPaths(mood: Mood) {
  const pixels = Array.from({ length: 40 }, () => Array<string>(48).fill("."));
  function stamp(x: number, y: number, rows: string[], mirror = false) {
    rows.forEach((row, j) => {
      [...row].forEach((pixel, i) => {
        if (pixel !== ".") pixels[y + j][x + (mirror ? row.length - i - 1 : i)] = pixel;
      });
    });
  }
  stamp(8, 1, portrait);
  stamp(32, 14, ["k..k", ".kk.", ".kk.", "k..k"]);
  stamp(33, 18, ["wwww"]);
  const eyes = mood === "offline" ? closedEyes : mood === "welcome" ? smileEyes : openEyes;
  const eyeY = mood === "offline" ? 24 : mood === "welcome" ? 23 : 21;
  stamp(15, eyeY, eyes);
  stamp(28, eyeY, eyes, true);
  stamp(15, 26, ["llll"]);
  stamp(29, 26, ["llll"]);
  if (mood === "offline") {
    stamp(23, 27, ["kk"]);
    stamp(41, 5, ["llll", "...l", "..l.", ".l..", "llll"]);
    stamp(39, 11, ["lll", ".l.", "lll"]);
  } else {
    stamp(22, 26, mood === "welcome" ? ["kkkk", "kllk", ".kk."] : ["k..k", ".kk."]);
    stamp(4, 11, sparkle);
    stamp(39, 7, sparkle);
  }
  if (mood === "welcome") {
    stamp(3, 23, [
      "..kk.kk...", ".kwkkwwk..", ".kwwkwwkk.", "kkwwwwwwk.", "kwwwwwwlk.",
      "klwwwwlk..", ".kwwwwkk..", "..kkkkklk.", "...kwllklk", "....kllllk", ".....kkllk", "......kkk.",
    ]);
  } else if (mood === "pair") {
    stamp(32, 25, [
      ".kkkkkkkkk.", "kwwwwwwwwwk", "kwkkkkkkkwk", "kwklllllkwk", "kwklkkklkwk",
      "kwklklklkwk", "kwklkkklkwk", "kwklllllkwk", "kwkkkkkkkwk", "kwwwkkwwwkk",
      "kkkkkkkkkwk", ".kkkkkkklwk", "..kllllkkk.", "..kkkkkk...",
    ]);
  } else if (mood === "empty") {
    stamp(40, 22, ["..l..", ".lll.", "..l.."]);
  }
  const paths = new Map<string, string>();
  pixels.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const key = row[x];
      const start = x++;
      while (row[x] === key) x++;
      if (key !== ".") paths.set(key, (paths.get(key) ?? "") + `M${start} ${y}h${x - start}v1H${start}z`);
    }
  });
  return [...paths];
}

export function KokoPal({ mood, size = 180 }: { mood: Mood; size?: number }) {
  const paths = useMemo(() => portraitPaths(mood), [mood]);
  // Keep every pixel boundary aligned to a physical screen pixel.
  const unit = Math.max(1, Math.round((size * PixelRatio.get()) / 48)) / PixelRatio.get();
  return (
    <Svg accessible={false} width={unit * 48} height={unit * 40} viewBox="0 0 48 40">
      {paths.map(([key, d]) => <Path key={key} fill={palette[key]} d={d} />)}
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

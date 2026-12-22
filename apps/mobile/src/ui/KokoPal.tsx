import { useMemo } from "react";
import { PixelRatio, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { T } from "./primitives";

type Mood = "welcome" | "pair" | "empty" | "offline";

// Each letter is one pixel. Merge horizontal runs by colour so the native
// SVG renderer only needs a handful of paths, even for the detailed hair.
const palette: Record<string, string> = {
  k: "#18252B", d: "#344452", t: "#597081", w: "#FFFFFF",
  h: "#EEFFB6", l: "#BEF661", g: "#8BD443", s: "#479650", a: "#245D4D",
  f: "#FFE7CE", p: "#FFBEA7", b: "#FB8B87", r: "#AA485F",
};

// Lime bob, crossed clips and an oversized zip-up hoodie.
const portrait = [
  "..................kkkk..........",
  "................kkglllk.........",
  "...............klgkkkk..........",
  "..............klgk..............",
  "..........kkkkkllkkkkk..........",
  ".......kkklllllhhlllllkkk.......",
  ".....kkglllhhhhhhhhhllllgkk.....",
  "....kglllhhhhllllllhhhlllgsk....",
  "...kglllhhllllllllllllhlllgsk...",
  "..kglllllllllllllllgllllllggsk..",
  "..klllgllllglllllllgllllglggsk..",
  ".kglllglllgllllglllglllllgllgsk.",
  ".kllhhlllhhlllhglllhhlllhhllgsk.",
  ".klhhlhlhhlllhhglhlhhhlhlhhggsk.",
  "kglllllgllllllgglllglllglglggssk",
  "kgllglgglllllggglllglllgkglggssk",
  "kgllglgllglggsgglglggllgskgggssk",
  "kgllggglgggsspsggggpsgllgkgggssk",
  "kgllgglgssppffpsggspfpsggkgggssk",
  "kgllgggsffffffffpsfffffpsklggssk",
  "kglglgsffffffffffffffffffklggssk",
  "kglglgkffffffffffffffffffklggssk",
  "kslglgkffffffffffffffffffklggssk",
  "ksgglgkffffffffffffffffffklggssk",
  "ksgglgkffffffffffffffffffklggssk",
  "ksggglkpffffffffffffffffpkgggssk",
  ".ksgglgkpffffffffffffffpkglggsk.",
  "kssggglskppffffffffffppksggggssk",
  "kkssgsgsskkppffffffppkkssgsgsskk",
  "..kksskkkglkkkkkkkkkklgkkksskk..",
  "....kk.khlglgkppppkglglhk.kk....",
  "......khlldglgkkkkglgdllhk......",
  ".....khlllddglgkkglgddlllhk.....",
  ".....kglgkdtdggllggdtdkglgk.....",
  "....klllgkddwddkkddwddkglllk....",
  "....kgllskddwddttddwddksllgk....",
  "....ksggskdddddkkdddddksggsk....",
  ".....kkkkkkkkkkkkkkkkkkkkkk.....",
];

const openEyes = [
  "kkkkk", ".kwdk", ".kddk", ".ksgk", ".khlk", "..kk.",
];
const closedEyes = ["k...k", ".kkk."];
const smileEyes = ["..kk.", ".k..k", "k...."];
const sparkle = ["..g..", "..l..", "glhlg", "..l..", "..g.."];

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
  stamp(15, 26, ["pbbp"]);
  stamp(29, 26, ["pbbp"]);
  if (mood === "offline") {
    stamp(23, 27, ["kk"]);
    stamp(41, 5, ["tttt", "...t", "..t.", ".t..", "tttt"]);
    stamp(39, 11, ["ttt", ".t.", "ttt"]);
  } else {
    stamp(22, 26, mood === "welcome" ? ["kkkk", "krrk", ".bb."] : ["k..k", ".kk."]);
    stamp(4, 11, sparkle);
    stamp(39, 7, sparkle);
  }
  if (mood === "welcome") {
    stamp(3, 23, [
      "..kk.kk...", ".kfkkpfk..", ".kffpffkk.", "kkffffffk.", "kffffffpk.",
      "kpffffpk..", ".kppppkk..", "..kkkkdgk.", "...khlldgk", "....kglllk", ".....ksggk", "......kkk.",
    ]);
  } else if (mood === "pair") {
    stamp(32, 25, [
      ".kkkkkkkkk.", "kdtttttttdk", "kdkkkkkkkdk", "kdklllllkdk", "kdklaaalkdk",
      "kdklalalkdk", "kdklaaalkdk", "kdklllllkdk", "kdkkkkkkkdk", "kdtdwwdtdkk",
      "kdddddddkfk", ".kkkkkkkpfk", "..kgllgkkk.", "..kkkkkk...",
    ]);
  } else if (mood === "empty") {
    stamp(40, 22, ["..g..", ".glg.", "..g.."]);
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

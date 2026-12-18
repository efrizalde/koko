// The wavy rule either side of a transcript event line, matching the desktop's (`apps/gpuix/src/transcript/WavyLine.tsx`):
// a gentle wave in Koko's brand accent, lime in dark and olive in light, kept translucent so it reads as a mark between
// turns. One long path per side, clipped by its flexing box and anchored at the label, so the two halves mirror.
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { KOKO_COLORS } from "../../../../packages/koko-client/src/brand";
import { useTheme } from "./theme";

const HEIGHT = 8;
const HALF = 10;
const AMPLITUDE = 1.75;
const STROKE = 1.5;
const WIDTH = 1200;
const OLIVE = "#526d28";

function wavePath(fromRight: boolean): string {
  const mid = HEIGHT / 2;
  const control = 2 * AMPLITUDE;
  const dir = fromRight ? -1 : 1;
  let d = `M${fromRight ? WIDTH : 0} ${mid} q${(dir * HALF) / 2} ${-control} ${dir * HALF} 0`;
  for (let x = HALF; x < WIDTH; x += HALF) d += ` t${dir * HALF} 0`;
  return d;
}

const LEFT = wavePath(true);
const RIGHT = wavePath(false);

export type WaveTone = "event" | "mark";

/** The wave's colour: the brand accent at a quiet alpha, stronger for the "Where you left off" mark. */
export function waveColor(dark: boolean, tone: WaveTone = "event"): string {
  const hex = dark ? KOKO_COLORS.lime : OLIVE;
  const alpha = tone === "mark" ? (dark ? 0.8 : 0.7) : dark ? 0.36 : 0.45;
  return `${hex}${Math.round(alpha * 255).toString(16).padStart(2, "0")}`;
}

export function WavyRule({ side, tone = "event" }: { side: "left" | "right"; tone?: WaveTone }) {
  const { dark } = useTheme();
  return (
    <View pointerEvents="none" style={{ flex: 1, minWidth: 24, height: HEIGHT, overflow: "hidden" }}>
      <View style={{ position: "absolute", top: 0, width: WIDTH, height: HEIGHT, ...(side === "left" ? { right: 0 } : { left: 0 }) }}>
        <Svg width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`}>
          <Path d={side === "left" ? LEFT : RIGHT} stroke={waveColor(dark, tone)} strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </Svg>
      </View>
    </View>
  );
}

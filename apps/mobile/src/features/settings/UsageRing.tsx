// A plan limit as a ring, filled by the reader's chosen direction and coloured
// only near the limit. A tick marks where even spending through the window
// would be (`limitPace().evenLeft`), flipped with the fill so it keeps naming
// the same point in the window, the same mark desktop draws on its bars. The
// colour always reads the used share, whichever way the ring fills.
import Svg, { Circle, Line } from "react-native-svg";
import { useTheme } from "../../ui/theme";
import { limitFillPercent, limitPaceTickPercent, limitTone, type LimitFillMode } from "./labels";

export function UsageRing({ percent, evenLeft, mode = "used", size = 24 }: { percent: number | null; evenLeft?: number | null; mode?: LimitFillMode; size?: number }) {
  const { colors } = useTheme();
  const stroke = 3;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const fill = limitFillPercent(percent, mode) ?? 0;
  const c = size / 2;
  // The tick sits at the even-pace point of the filled share: the share of the
  // window past in used-fill, the share still to come in remaining-fill.
  const angle = evenLeft == null ? null : (limitPaceTickPercent(evenLeft, mode) / 100) * 2 * Math.PI;
  const point = (radius: number) => ({ x: c + radius * Math.sin(angle!), y: c - radius * Math.cos(angle!) });
  const inner = angle == null ? null : point(r - stroke + 0.5);
  const outer = angle == null ? null : point(Math.min(c - 0.75, r + stroke / 2 + 0.5));
  return (
    <Svg width={size} height={size} accessible={false}>
      <Circle cx={c} cy={c} r={r} stroke={colors.raised} strokeWidth={stroke} fill="none" />
      {fill > 0 ? (
        <Circle
          cx={c}
          cy={c}
          r={r}
          stroke={colors[limitTone(percent)]}
          strokeWidth={stroke}
          strokeLinecap="round"
          fill="none"
          strokeDasharray={`${(circumference * fill) / 100} ${circumference}`}
          transform={`rotate(-90 ${c} ${c})`}
        />
      ) : null}
      {inner && outer ? (
        <Line x1={inner.x} y1={inner.y} x2={outer.x} y2={outer.y} stroke={colors.secondary} strokeWidth={1.5} strokeLinecap="round" />
      ) : null}
    </Svg>
  );
}

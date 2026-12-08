// A plan limit as a ring: the share used, coloured only near the limit. A tick marks where even spending through the
// window would be (`limitPace().evenLeft`), the same mark desktop draws on its bars.
import Svg, { Circle, Line } from "react-native-svg";
import { useTheme } from "../../ui/theme";
import { limitTone } from "./labels";

export function UsageRing({ percent, evenLeft, size = 24 }: { percent: number | null; evenLeft?: number | null; size?: number }) {
  const { colors } = useTheme();
  const stroke = 3;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const used = percent ?? 0;
  const c = size / 2;
  // The ring fills with what is used, so the even-pace point sits at the share of the window already past.
  const angle = evenLeft == null ? null : ((100 - evenLeft) / 100) * 2 * Math.PI;
  const point = (radius: number) => ({ x: c + radius * Math.sin(angle!), y: c - radius * Math.cos(angle!) });
  const inner = angle == null ? null : point(r - stroke + 0.5);
  const outer = angle == null ? null : point(Math.min(c - 0.75, r + stroke / 2 + 0.5));
  return (
    <Svg width={size} height={size} accessible={false}>
      <Circle cx={c} cy={c} r={r} stroke={colors.raised} strokeWidth={stroke} fill="none" />
      {used > 0 ? (
        <Circle
          cx={c}
          cy={c}
          r={r}
          stroke={colors[limitTone(percent)]}
          strokeWidth={stroke}
          strokeLinecap="round"
          fill="none"
          strokeDasharray={`${(circumference * used) / 100} ${circumference}`}
          transform={`rotate(-90 ${c} ${c})`}
        />
      ) : null}
      {inner && outer ? (
        <Line x1={inner.x} y1={inner.y} x2={outer.x} y2={outer.y} stroke={colors.secondary} strokeWidth={1.5} strokeLinecap="round" />
      ) : null}
    </Svg>
  );
}

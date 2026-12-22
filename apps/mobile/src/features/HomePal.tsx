import Svg, { Path } from "react-native-svg";
import { useTheme } from "../ui/theme";

export function HomePal({ size }: { size: number }) {
  const { dark } = useTheme();
  const ink = "#17281F";
  const lime = "#BFF570";
  return (
    <Svg width={size} height={size * 0.84} viewBox="0 0 36 30" accessible={false}>
      <Path fill={dark ? "#324353" : "#DFE7F0"} d="M5 26h26v1H5z" />
      <Path fill={ink} d="M9 7h18v1h1v1h1v13h-1v1h-1v1H9v-1H8v-1H7V9h1V8h1zM11 24h4v2h-4zM21 24h4v2h-4z" />
      <Path fill={lime} d="M10 8h16v1h1v1h1v11h-1v1h-1v1H10v-1H9v-1H8V10h1V9h1zM17 8V4h-3V3h-1V1h3v1h2v2h1V3h3V2h2v3h-6v3z" />
      <Path fill="#88BD49" d="M10 22h16v1H10zM11 24h3v2h-3zM21 24h3v2h-3zM17 5h1v3h-1z" />
      <Path fill={ink} d="M11 10h14v1h1v8h-1v1H11v-1h-1v-8h1z" />
      <Path fill={lime} d="M13 13h2v3h-2zM21 13h2v3h-2zM16 16h1v1h2v-1h1v1h-1v1h-2v-1h-1z" />
      <Path fill="#FFAB94" d="M11 16h2v1h-2zM23 16h2v1h-2z" />
      <Path fill={dark ? "#72E3BB" : "#087E61"} d="M2 10h1v1h1v1H3v1H2v-1H1v-1h1zM32 4h1v1h1v1h-1v1h-1V6h-1V5h1z" />
    </Svg>
  );
}

import Svg, { Path } from "react-native-svg";
import { useTheme } from "./theme";

export const brandPath = "M28 27 V93 M28 60 L60 27 M28 60 L60 93 M60 27 V93 M60 60 L92 27 M60 60 L92 93";

export function Brand({ size = 38 }: { size?: number }) {
  const { colors } = useTheme();
  return (
    <Svg width={size} height={size} viewBox="0 0 120 120" accessible={false}>
      <Path d={brandPath} fill="none" stroke={colors.ink} strokeWidth={9} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

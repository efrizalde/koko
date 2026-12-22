import type { SymbolViewProps } from "expo-symbols";
import semiBold from "expo-symbols/androidWeights/semiBold";

// Android half of iconWeight.ts: SymbolView only honours a weight there
// when it carries the bundled Material font for that weight.
export const iconWeight: SymbolViewProps["weight"] = { ios: "semibold", android: semiBold };

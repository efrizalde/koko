import type { SymbolViewProps } from "expo-symbols";
import semiBold from "expo-symbols/androidWeights/semiBold";

// Web half of iconWeight.ts: web draws the Material glyphs, so it needs the
// bundled semibold Material font just like Android.
export const iconWeight: SymbolViewProps["weight"] = { ios: "semibold", android: semiBold };

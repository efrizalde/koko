import type { SymbolViewProps } from "expo-symbols";

// Icons render semibold everywhere: filled glyphs (icons.ts) at semibold
// weight are the silhouette language. iOS takes the weight name directly;
// Android and web need the bundled semibold Material font, which lives in
// the platform variants of this file so the ~1 MB font stays out of the
// iOS bundle.
export const iconWeight: SymbolViewProps["weight"] = "semibold";

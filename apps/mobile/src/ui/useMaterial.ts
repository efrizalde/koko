import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform } from "react-native";
import { resolveMaterial, type Material, type MaterialSettings } from "./materialModel";

/**
 * The shared surface material, read live from the system accessibility
 * settings: Reduce Transparency and Increase Contrast on iOS, high-contrast
 * text on Android. Toggling either setting re-renders the surfaces that use
 * this hook, with no restart.
 */
export function useMaterial(): Material {
  const [settings, setSettings] = useState<MaterialSettings>({
    reduceTransparency: false,
    increaseContrast: false,
  });
  useEffect(() => {
    let live = true;
    const set = (patch: Partial<MaterialSettings>) => {
      if (live) setSettings((old) => ({ ...old, ...patch }));
    };
    const subs: { remove: () => void }[] = [];
    if (Platform.OS === "ios") {
      void AccessibilityInfo.isReduceTransparencyEnabled()
        .then((reduceTransparency) => set({ reduceTransparency }))
        .catch(() => {});
      subs.push(
        AccessibilityInfo.addEventListener("reduceTransparencyChanged", (reduceTransparency) =>
          set({ reduceTransparency }),
        ),
      );
      void AccessibilityInfo.isDarkerSystemColorsEnabled()
        .then((increaseContrast) => set({ increaseContrast }))
        .catch(() => {});
      subs.push(
        AccessibilityInfo.addEventListener("darkerSystemColorsChanged", (increaseContrast) =>
          set({ increaseContrast }),
        ),
      );
    } else if (Platform.OS === "android") {
      void AccessibilityInfo.isHighTextContrastEnabled()
        .then((increaseContrast) => set({ increaseContrast }))
        .catch(() => {});
      subs.push(
        AccessibilityInfo.addEventListener("highTextContrastChanged", (increaseContrast) =>
          set({ increaseContrast }),
        ),
      );
    }
    return () => {
      live = false;
      for (const sub of subs) sub.remove();
    };
  }, []);
  return resolveMaterial(settings);
}

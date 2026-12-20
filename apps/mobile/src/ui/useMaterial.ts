import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as SecureStore from "expo-secure-store";
import { AccessibilityInfo, Platform } from "react-native";
import { parseMaterialMode, surfaceMaterial, type MaterialMode, type MaterialSettings } from "./materialModel";

const key = "koko.material";
const defaults = { reduceTransparency: false, increaseContrast: false };
const MaterialContext = createContext({
  ...surfaceMaterial(defaults, "adaptive"),
  setMode: (_mode: MaterialMode) => {},
});

export function useMaterial() {
  return useContext(MaterialContext);
}

/**
 * The shared surface material, read live from the system accessibility
 * settings: Reduce Transparency and Increase Contrast on iOS, high-contrast
 * text on Android. Toggling either setting re-renders the surfaces that use
 * this hook, with no restart.
 */
export function MaterialProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<MaterialSettings>(defaults);
  const [mode, update] = useState<MaterialMode>("adaptive");
  const changed = useRef(false);
  const writes = useRef(Promise.resolve());
  const setMode = useCallback((next: MaterialMode) => {
    changed.current = true;
    update(next);
    if (Platform.OS !== "web") {
      writes.current = writes.current.then(() => SecureStore.setItemAsync(key, next)).catch(() => {});
    }
  }, []);
  useEffect(() => {
    let live = true;
    if (Platform.OS !== "web") {
      void SecureStore.getItemAsync(key).then(raw => {
        if (live && !changed.current) update(parseMaterialMode(raw));
      }).catch(() => {});
    }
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
  const value = useMemo(() => ({ ...surfaceMaterial(settings, mode), setMode }), [settings, mode, setMode]);
  return createElement(MaterialContext.Provider, { value }, children);
}

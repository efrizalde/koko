import { KOKO_COLORS } from "../../../../packages/koko-client/src/brand";
import * as SecureStore from "expo-secure-store";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from "react";
import {
  Appearance as NativeAppearance,
  Platform,
  useColorScheme,
} from "react-native";
import {
  DEFAULT_TEXT_SCALE,
  parseTextScale,
  scaleTypeTable,
  type TextScale,
} from "./textScale";
import {
  DEFAULT_ICON_SET,
  downloadedArtworkId,
  parseIconSet,
  type IconSetId,
} from "./iconSets";
import {
  EMPTY_INSTALLED_INDEX,
  iconPack,
  type InstalledIndex,
} from "./iconPacks.ts";
import { loadInstalledIndex, loadInstalledPack } from "./iconPackStore";

// Koko palette. `background` is a plain page, `grouped` a settings-style page
// behind `surface` groups, `raised` a control fill (fields, chips, pressed rows).
// `card` lifts a block off `background` where `surface` would not show.
const light = {
  background: "#F1F0EA",
  grouped: "#F2F2F7",
  surface: "#FFFFFF",
  card: "#F4F4F5",
  raised: "#F2F2F2",
  ink: "#151515",
  secondary: "#666666",
  muted: "#777777",
  line: "#E5E5E5",
  inverse: "#FFFFFF",
  accent: "#0969DA",
  accentSoft: "#EAF3FF",
  /** The one commit button per screen. Never pure white in dark mode. */
  prominent: "#151515",
  onProminent: "#FFFFFF",
  /** Text on an `accent` fill (count badges). */
  onAccent: "#FFFFFF",
  positive: "#008A38",
  negative: "#BA2623",
  negativeSoft: "#FCEBEA",
  warning: "#856014",
  warningSoft: "#FAF2DF",
  code: "#F5F5F5",
  /** Dialog backdrop. Sheets use `scrim` (32 % light, 48 % dark), menus `scrimLight` (20 % / 36 %). */
  backdrop: "#00000066",
  scrim: "#00000052",
  scrimLight: "#00000033",
  /** Bar tint over blur (iOS) and the opaque bar fill (Android). */
  chrome: "#FFFFFFB8",
};
const dark: typeof light = {
  background: "#151515",
  grouped: "#111111",
  surface: "#202020",
  card: "#232325",
  raised: "#2B2B2B",
  ink: "#F1F0EA",
  secondary: "#B3B3B3",
  muted: "#999999",
  line: "#333333",
  inverse: "#181818",
  accent: KOKO_COLORS.lime,
  accentSoft: "#363F27",
  prominent: KOKO_COLORS.lime,
  onProminent: "#141414",
  onAccent: KOKO_COLORS.carbon,
  positive: "#40C977",
  negative: "#FA423E",
  negativeSoft: "#3A2222",
  warning: "#DFBD7C",
  warningSoft: "#383024",
  code: "#222222",
  backdrop: "#00000088",
  // Black over a near-black page needs about twice the light theme's alpha to
  // read as dimmed at all (a 20 % menu scrim was invisible on Android dark).
  scrim: "#0000007A",
  scrimLight: "#0000005C",
  chrome: "#181818B8",
};
export type Colors = typeof light;
export type ColorToken = keyof Colors;

// Android paints the selection color directly behind the text. Keep the
// caret and handles solid while letting light text show through the lime.
export function inputSelection(colors: Colors) {
  if (Platform.OS === "android" && colors === dark) {
    return {
      selectionColor: `${colors.accent}40`,
      cursorColor: colors.accent,
      selectionHandleColor: colors.accent,
    };
  }
  return { selectionColor: colors.accent };
}

export type Appearance = "system" | "light" | "dark";
export type HomeStyle = "full" | "minima";
const HOME_KEY = "koko.home.style";

const ThemeContext = createContext({
  homeStyle: "full" as HomeStyle,
  setHomeStyle: (_: HomeStyle) => {},
  colors: light,
  dark: false,
  appearance: "system" as Appearance,
  setAppearance: (_: Appearance) => {},
});
export function ThemeProvider({ children }: PropsWithChildren) {
  const system = useColorScheme();
  const [choice, choose] = useState<HomeStyle>();
  useEffect(() => {
    if (Platform.OS === "web") return;
    void SecureStore.getItemAsync(HOME_KEY).then((saved) => {
      // A selection made while storage was loading takes precedence.
      choose((current) => current ?? (saved === "minima" ? "minima" : "full"));
    }).catch(() => {});
  }, []);
  const setHomeStyle = (value: HomeStyle) => {
    choose(value);
    if (Platform.OS !== "web")
      void SecureStore.setItemAsync(HOME_KEY, value).catch(() => {});
  };
  const [appearance, updateAppearance] = useState<Appearance>("system");
  useEffect(() => {
    if (Platform.OS !== "web")
      void SecureStore.getItemAsync("koko.ink.appearance")
        .then((value) => {
          if (value === "system" || value === "light" || value === "dark")
            updateAppearance(value);
        })
        .catch(() => {});
  }, []);
  useEffect(() => {
    NativeAppearance.setColorScheme(
      appearance === "system" ? "unspecified" : appearance,
    );
  }, [appearance]);
  const setAppearance = (value: Appearance) => {
    updateAppearance(value);
    if (Platform.OS !== "web")
      void SecureStore.setItemAsync("koko.ink.appearance", value).catch(
        () => {},
      );
  };
  const isDark =
    appearance === "dark" || (appearance === "system" && system === "dark");
  return (
    <ThemeContext.Provider
      value={{
        colors: isDark ? dark : light,
        dark: isDark,
        appearance,
        setAppearance,
        homeStyle: choice ?? "full",
        setHomeStyle,
      }}
    >
      <TextScaleProvider>
        <MathProvider>
          <IconSetProvider>{children}</IconSetProvider>
        </MathProvider>
      </TextScaleProvider>
    </ThemeContext.Provider>
  );
}
export const useTheme = () => useContext(ThemeContext);

// The reader's text size, on this device only (never synced to a computer).
// Its own context, so changing it re-renders text and not every colour reader.
const TEXT_SCALE_KEY = "koko.ink.textSize";
const TextScaleContext = createContext({
  textScale: DEFAULT_TEXT_SCALE as TextScale,
  setTextScale: (_: TextScale) => {},
});
function TextScaleProvider({ children }: PropsWithChildren) {
  const [textScale, updateTextScale] = useState<TextScale>(DEFAULT_TEXT_SCALE);
  useEffect(() => {
    if (Platform.OS !== "web")
      void SecureStore.getItemAsync(TEXT_SCALE_KEY)
        .then((value) => updateTextScale(parseTextScale(value)))
        .catch(() => {});
  }, []);
  const value = useMemo(
    () => ({
      textScale,
      setTextScale: (next: TextScale) => {
        updateTextScale(next);
        if (Platform.OS !== "web")
          void SecureStore.setItemAsync(TEXT_SCALE_KEY, String(next)).catch(
            () => {},
          );
      },
    }),
    [textScale],
  );
  return (
    <TextScaleContext.Provider value={value}>
      {children}
    </TextScaleContext.Provider>
  );
}
// Both Appearance switches default to on. A late read must not undo a tap.
function useDeviceSwitch(key: string) {
  const [enabled, update] = useState<boolean | null>(null);
  useEffect(() => {
    if (Platform.OS === "web") return;
    void SecureStore.getItemAsync(key)
      .then((value) => update((current) => current ?? value !== "off"))
      .catch(() => {});
  }, [key]);
  const setEnabled = useCallback((next: boolean) => {
    update(next);
    if (Platform.OS !== "web")
      void SecureStore.setItemAsync(key, next ? "on" : "off").catch(() => {});
  }, [key]);
  return [enabled ?? true, setEnabled] as const;
}

// Whether replies and Markdown previews typeset formulas on this phone (#75), the
// mobile half of the desktop's per-device switch. On by default; off restores the
// plain-text rendering exactly. Stored on this device only, never synced.
const MATH_KEY = "koko.ink.math";
const MathContext = createContext({
  mathEnabled: true,
  setMathEnabled: (_: boolean) => {},
});
function MathProvider({ children }: PropsWithChildren) {
  const [mathEnabled, setMathEnabled] = useDeviceSwitch(MATH_KEY);
  const value = useMemo(
    () => ({ mathEnabled, setMathEnabled }),
    [mathEnabled, setMathEnabled],
  );
  return <MathContext.Provider value={value}>{children}</MathContext.Provider>;
}
/** The per-device math switch and its setter, for Settings › Appearance. */
export const useMathSetting = () => useContext(MathContext);

// Which icon set draws the app on this phone (Settings › Appearance).
// Line until the reader picks another; stored on this device only,
// never synced. A stored value that names no set, or a downloaded pack
// that is no longer installed or no longer verifies, falls back to
// Line and the stored value is corrected. Downloaded packs draw Anime
// artwork until their file is loaded and verified, never a blank.
const ICON_SET_KEY = "koko.ink.iconSet";
const IconSetContext = createContext({
  iconSet: DEFAULT_ICON_SET as IconSetId,
  iconAnimation: true,
  setIconAnimation: (_: boolean) => {},
  setIconSet: (_: IconSetId, _index?: InstalledIndex) => {},
  installedIndex: EMPTY_INSTALLED_INDEX as InstalledIndex,
  setInstalledIndex: (_: InstalledIndex) => {},
  // Bumps when downloaded artwork lands in memory, so icons redraw.
  packRevision: 0,
});
function IconSetProvider({ children }: PropsWithChildren) {
  const [iconAnimation, setIconAnimation] = useDeviceSwitch("koko.ink.iconAnimation");
  const [iconSet, updateIconSet] = useState<IconSetId>(DEFAULT_ICON_SET);
  const [installedIndex, updateInstalledIndex] =
    useState<InstalledIndex>(EMPTY_INSTALLED_INDEX);
  const [packRevision, setPackRevision] = useState(0);
  const persist = (next: IconSetId) => {
    if (Platform.OS !== "web")
      void SecureStore.setItemAsync(ICON_SET_KEY, next).catch(() => {});
  };
  useEffect(() => {
    if (Platform.OS === "web") return;
    const index = loadInstalledIndex();
    updateInstalledIndex(index);
    void SecureStore.getItemAsync(ICON_SET_KEY)
      .then(async (value) => {
        const resolved = parseIconSet(value, index);
        const pack = iconPack(resolved);
        if (pack && !pack.predownloaded) {
          if (await loadInstalledPack(pack, index)) {
            updateIconSet(resolved);
            setPackRevision((revision) => revision + 1);
          } else {
            updateIconSet(DEFAULT_ICON_SET);
            persist(DEFAULT_ICON_SET);
          }
        } else {
          updateIconSet(resolved);
          if (value !== null && value !== resolved) persist(resolved);
        }
      })
      .catch(() => {});
    // Runs once: the index and preference are read at launch only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const value = useMemo(
    () => ({
      iconSet,
      iconAnimation,
      setIconAnimation,
      installedIndex,
      packRevision,
      setInstalledIndex: updateInstalledIndex,
      setIconSet: (next: IconSetId, indexOverride?: InstalledIndex) => {
        const index = indexOverride ?? installedIndex;
        const resolved = parseIconSet(next, index);
        updateIconSet(resolved);
        persist(resolved);
        const pack = iconPack(resolved);
        if (pack && !pack.predownloaded && downloadedArtworkId() !== resolved) {
          void loadInstalledPack(pack, index).then((loaded) => {
            if (loaded) setPackRevision((revision) => revision + 1);
            else {
              updateIconSet(DEFAULT_ICON_SET);
              persist(DEFAULT_ICON_SET);
            }
          });
        }
      },
    }),
    // persist is stable in practice (SecureStore only).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [iconSet, iconAnimation, setIconAnimation, installedIndex, packRevision],
  );
  return (
    <IconSetContext.Provider value={value}>{children}</IconSetContext.Provider>
  );
}
/** The chosen icon set, installed packs, and setters, for Settings › Appearance. */
export const useIconSetSetting = () => useContext(IconSetContext);
/** The icon set every Icon draws from. */
export const useIconSet = () => useContext(IconSetContext).iconSet;
/** Whether formulas typeset on this phone. */
export const useMathEnabled = () => useContext(MathContext).mathEnabled;

/** The in-app text size multiplier (1 by default). The system font scale applies on top. */
export const useTextScale = () => useContext(TextScaleContext);
/** The type scale at the reader's text size; the same objects for every caller at one size. */
export const useType = () => scaleTypeTable(type, useContext(TextScaleContext).textScale);

/**
 * Spacing. Within a group items sit `sm` apart; groups sit `2xl` apart (at least
 * twice the inner gap). Single-line rows pad 11 vertically (44 pt), rows with a
 * subtitle 10. Use `gutter()` for the page edge.
 */
export const space = {
  "2xs": 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  "2xl": 32,
  "3xl": 48,
} as const;
/** Page side margin: 16 on phones, 24 once the content column is 600 pt wide. */
export const gutter = (width: number) => (width >= 600 ? space.xl : space.lg);
/** Readable content column. */
export const CONTENT_MAX_WIDTH = 760;

/**
 * Corner radii. Nested surfaces are concentric: inner = outer − padding (a menu
 * row inside a `lg` menu with 6 pt padding is `md`). Never use other values.
 */
export const radius = {
  xs: 6,
  sm: 10,
  md: 14,
  lg: 20,
  xl: 28,
  full: 999,
} as const;

/** Monospace for commands, paths, branches, code: SF Mono on iOS, Roboto Mono-ish on Android. */
export const MONO = Platform.select({ ios: "ui-monospace", default: "monospace" });

/**
 * Type scale. Sizes are iOS Dynamic Type "Large" defaults and Android sp; text
 * scales with the system setting (see `T` for the per-role ceilings).
 * iOS style → Android M3 role:
 *   largeTitle Large Title → headlineMedium · title Title 2 → titleLarge ·
 *   headline Headline → titleMedium · body Body → bodyLarge · callout Callout →
 *   bodyLarge · subhead Subheadline → bodyMedium · footnote Footnote → bodySmall ·
 *   sectionHeader Footnote semibold → labelLarge · caption Caption 1 → labelMedium.
 */
const scale = {
  largeTitle: { fontSize: 34, lineHeight: 41, letterSpacing: -0.4, fontWeight: "700" },
  title: { fontSize: 22, lineHeight: 28, letterSpacing: -0.3, fontWeight: "600" },
  headline: { fontSize: 17, lineHeight: 22, letterSpacing: -0.2, fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 24, letterSpacing: -0.2, fontWeight: "400" },
  /** Long-form reading (assistant answers, note bodies): body with more leading. */
  prose: { fontSize: 17, lineHeight: 26, letterSpacing: -0.2, fontWeight: "400" },
  callout: { fontSize: 16, lineHeight: 21, letterSpacing: -0.1, fontWeight: "400" },
  subhead: { fontSize: 15, lineHeight: 20, letterSpacing: -0.1, fontWeight: "400" },
  /** Control labels: buttons, chips, segmented items. */
  label: { fontSize: 15, lineHeight: 20, letterSpacing: -0.1, fontWeight: "500" },
  footnote: { fontSize: 13, lineHeight: 18, letterSpacing: 0, fontWeight: "400" },
  sectionHeader: { fontSize: 13, lineHeight: 18, letterSpacing: 0, fontWeight: "600" },
  caption: { fontSize: 12, lineHeight: 16, letterSpacing: 0, fontWeight: "400" },
  /** Inline machine text in rows: commands, paths, branches. */
  code: { fontSize: 13, lineHeight: 18, letterSpacing: 0, fontFamily: MONO, fontWeight: "400" },
  /** Blocks of code and terminal-like output. */
  mono: { fontSize: 13, lineHeight: 20, letterSpacing: 0, fontFamily: MONO, fontWeight: "400" },
} as const;
export const type = {
  ...scale,
  /** @deprecated Use `largeTitle`. */
  display: scale.largeTitle,
  /** @deprecated Use `headline`. */
  heading: scale.headline,
} as const;
export type TypeRole = keyof typeof type;
/** Dynamic Type ceiling per role: rows and titles stop at 160 %, reading text at 200 %. */
export const maxScale = (role: TypeRole) =>
  role === "body" || role === "prose" || role === "callout" ? 2 : 1.6;

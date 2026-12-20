// The phone bottom bar: a floating glass dock with Home, the reader's first
// enabled sections and More on the left, plus a separate Search lens that
// opens the Threads screen's search. Order and hidden sections come from
// Settings › Bottom bar (`state/bottomBar.ts`). The bar only shows on the
// top-level section screens of the phone layout; detail screens, sheets and
// the tablet sidebar keep their own chrome.
import { ActivitySurface } from "../ui/ActivitySurface";
import { LinearGradient } from "expo-linear-gradient";
import { router, useGlobalSearchParams, usePathname } from "expo-router";
import { useEffect } from "react";
import {
  I18nManager,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { glide, LiquidLens, useGlassScene, useGlassTouch } from "../ui/LiquidLens";
import {
  requestActivityHome,
  setActivityDockCollapsed,
  useActivityDockCollapsed,
} from "../state/activityDock";
import { useBottomBarPrefs } from "../state/bottomBar";
import {
  bottomBarLayout,
  type BottomBarSectionId,
} from "../state/bottomBarModel";
import { useLayout } from "../state/layout";
import { MenuButton } from "../ui/ActionMenu";
import type { MenuItem } from "../ui/menuModel";
import { Icon, Tap, type IconName } from "../ui/primitives";
import { radius, useTheme } from "../ui/theme";
import { useAppValue } from "../state/runtime";

export type BottomBarSection = {
  title: string;
  /** The bar's short label, when the title is long. */
  short: string;
  icon: IconName;
  href: string | { pathname: string; params: Record<string, string> };
};

export const BOTTOM_BAR_SECTIONS: Record<BottomBarSectionId, BottomBarSection> = {
  tasks: { title: "Tasks", short: "Tasks", icon: "checklist", href: "/todo" },
  notes: { title: "Notes", short: "Notes", icon: "doc.text", href: "/notes" },
  projects: { title: "Projects", short: "Projects", icon: "folder", href: "/projects" },
  pulls: { title: "Pull requests", short: "Pulls", icon: "arrow.triangle.pull", href: "/pulls" },
  schedules: { title: "Schedules", short: "Schedules", icon: "calendar", href: "/schedules" },
  activity: { title: "Activity", short: "Activity", icon: "waveform.path", href: "/activity" },
  usage: {
    title: "Usage",
    short: "Usage",
    icon: "chart.bar",
    href: { pathname: "/settings-detail", params: { category: "usage" } },
  },
  sessions: {
    title: "Resume a session",
    short: "Sessions",
    icon: "clock.arrow.circlepath",
    href: "/sessions",
  },
};

const SECTION_PATHS: Record<string, BottomBarSectionId> = {
  "/todo": "tasks",
  "/notes": "notes",
  "/projects": "projects",
  "/pulls": "pulls",
  "/schedules": "schedules",
  "/activity": "activity",
  "/sessions": "sessions",
};

/** Screens the bar belongs on; everywhere else it would fight the screen's own chrome. */
const BAR_PATHS = new Set([
  "/",
  "/library",
  "/settings",
  "/settings-detail",
  ...Object.keys(SECTION_PATHS),
]);

const DOCK_HEIGHT = 60;
const DOCK_EDGE = 18;
const DOCK_TOP = 18;
const DOCK_GAP = 12;
const DOCK_TRACK_PAD = 5;
const DOCK_GLYPH = 24;

function open(href: BottomBarSection["href"] | string) {
  setActivityDockCollapsed(false);
  router.navigate(href as never);
}

function GlassSurface({ scene }: { scene: ReturnType<typeof useGlassScene> }) {
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <ActivitySurface variant="glass" sampleBackdrop={!!scene} style={StyleSheet.absoluteFill} />
      <LiquidLens scene={scene} />
    </View>
  );
}

/** One dock glyph; the selected slot sits in a lighter inset pill. */
function DockGlyph({
  icon,
  selected,
  size = DOCK_GLYPH,
}: {
  icon: IconName;
  selected: boolean;
  size?: number;
}) {
  const { colors, dark } = useTheme();
  return (
    <Icon name={icon} size={size} color={selected ? (dark ? "#84C1FF" : colors.accent) : colors.ink} />
  );
}

function DockTab({
  title,
  icon,
  selected,
  onPress,
}: {
  title: string;
  icon: IconName;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Tap
      label={title}
      selected={selected}
      feedback="highlight"
      onPress={onPress}
      style={{
        flex: 1,
        height: DOCK_HEIGHT,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.full,
      }}
    >
      <DockGlyph icon={icon} selected={selected} />
    </Tap>
  );
}

export function BottomBar() {
  const { regular } = useLayout();
  const pathname = usePathname();
  const paired = useAppValue(state => !!state.activeId);
  const floating = pathname === "/" && paired;
  const params = useGlobalSearchParams<{ category?: string }>();
  const { prefs } = useBottomBarPrefs();
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const collapsed = useActivityDockCollapsed();

  const current: BottomBarSectionId | "home" | "threads" | "settings" | null =
    pathname === "/"
      ? "home"
      : pathname === "/library"
        ? "threads"
        : pathname === "/settings" ||
            (pathname === "/settings-detail" && params.category !== "usage")
          ? "settings"
          : pathname === "/settings-detail"
            ? "usage"
            : (SECTION_PATHS[pathname] ?? null);
  const { bar, overflow } = bottomBarLayout(prefs, current);
  const slotCount = bar.length + 2;
  const expandedWidth = Math.max(
    DOCK_HEIGHT,
    width - DOCK_EDGE * 2 - DOCK_GAP - DOCK_HEIGHT,
  );
  const slotWidth = Math.max(0, (expandedWidth - DOCK_TRACK_PAD * 2) / slotCount);
  const homeCenter = DOCK_TRACK_PAD + slotWidth / 2;
  const collapseShift =
    (DOCK_HEIGHT / 2 - homeCenter) * (I18nManager.isRTL ? -1 : 1);

  const scene = useGlassScene(floating && !regular, true);
  const pill = useGlassTouch();
  const search = useGlassTouch();
  const progress = useSharedValue(collapsed ? 0 : 1);
  useEffect(() => {
    progress.value = withSpring(collapsed ? 0 : 1, glide);
  }, [collapsed, progress]);
  // Collapse belongs to the feed's scroll position, not to the next screen.
  useEffect(() => {
    setActivityDockCollapsed(false);
  }, [pathname]);

  const pillWidth = useAnimatedStyle(() => {
    const p = Math.min(1, Math.max(0, progress.value));
    return { width: DOCK_HEIGHT + p * (expandedWidth - DOCK_HEIGHT) };
  });
  const trackOffset = useAnimatedStyle(() => {
    const p = Math.min(1, Math.max(0, progress.value));
    return { transform: [{ translateX: (1 - p) * collapseShift }] };
  });
  const itemsOpacity = useAnimatedStyle(() => ({
    opacity: Math.min(1, Math.max(0, progress.value)),
  }));


  const moreSelected =
    current === "settings" ||
    (current !== null &&
      overflow.includes(current as BottomBarSectionId));
  const searchSelected = current === "threads";
  const activeSlot = current === "home" ? 0 : moreSelected ? slotCount - 1
    : bar.findIndex(id => id === current) + 1;
  const slot = useSharedValue(activeSlot);
  useEffect(() => {
    slot.value = withSpring(activeSlot, glide);
  }, [activeSlot, slot]);
  const selection = useAnimatedStyle(() => {
    const p = Math.min(1, Math.max(0, progress.value));
    const width = (DOCK_HEIGHT - 2 * DOCK_TRACK_PAD) * (1 - p) + slotWidth * p;
    return { width, start: homeCenter + slot.value * slotWidth - width / 2 };
  });

  if (regular || !BAR_PATHS.has(pathname)) return null;
  const moreItems: MenuItem[] = [
    ...overflow.map<MenuItem>((id) => ({
      title: BOTTOM_BAR_SECTIONS[id].title,
      icon: BOTTOM_BAR_SECTIONS[id].icon,
      checked: current === id,
      onPress: () => open(BOTTOM_BAR_SECTIONS[id].href),
    })),
    {
      title: "Settings",
      icon: "gearshape",
      checked: current === "settings",
      onPress: () => open("/settings"),
    },
  ];


  return (
    <View
      pointerEvents="box-none"
      style={{
        ...(floating ? { position: "absolute" as const, left: 0, right: 0, bottom: 0 } : {}),
        paddingTop: DOCK_TOP,
        paddingBottom: insets.bottom + 18,
        paddingHorizontal: DOCK_EDGE,
        backgroundColor: floating ? "transparent" : colors.background,
      }}
    >
      <LinearGradient
        pointerEvents="none"
        colors={floating ? ["transparent", dark ? "#192938CC" : "#DDEBFF9A"] : [colors.background, dark ? "#192938" : "#D8EBF6"]}
        style={StyleSheet.absoluteFill}
      />
      <View
        accessibilityRole="tablist"
        accessibilityLabel="Sections"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: DOCK_GAP,
        }}
      >
        <Animated.View
          {...pill.events}
          style={[
            {
              height: DOCK_HEIGHT,
              borderRadius: radius.full,
              boxShadow: dark
                ? "0 8px 24px #00000055"
                : "0 8px 24px #0000001A",
            },
            pillWidth, pill.style,
          ]}
        >
          <View style={{ flex: 1, borderRadius: radius.full, overflow: "hidden" }}>
            <GlassSurface scene={scene} />
            <Animated.View
              style={[
                {
                  width: expandedWidth,
                  height: DOCK_HEIGHT,
                  flexDirection: "row",
                  alignItems: "stretch",
                  paddingHorizontal: DOCK_TRACK_PAD,
                },
                trackOffset,
              ]}
            >
              {!searchSelected && (
                <Animated.View
                  pointerEvents="none"
                  style={[{
                    position: "absolute", top: 5, bottom: 5, borderRadius: radius.full,
                    backgroundColor: dark ? "#192129BA" : "#FFFFFFAF",
                    borderWidth: 1, borderColor: dark ? "#FFFFFF66" : "#FFFFFF",
                    borderTopColor: dark ? "#FFFFFFBA" : "#FFFFFF",
                    boxShadow: "0 2px 5px #00000014",
                  }, selection]}
                />
              )}
              <DockTab
                title="Home"
                icon="house"
                selected={current === "home"}
                onPress={() => {
                  if (current !== "home") open("/");
                  else if (collapsed) setActivityDockCollapsed(false);
                  else requestActivityHome();
                }}
              />
              <Animated.View
                pointerEvents={collapsed ? "none" : "auto"}
                accessibilityElementsHidden={collapsed}
                importantForAccessibility={
                  collapsed ? "no-hide-descendants" : "auto"
                }
                style={[
                  {
                    flex: Math.max(1, slotCount - 1),
                    flexDirection: "row",
                    alignItems: "stretch",
                  },
                  itemsOpacity,
                ]}
              >
                {bar.map((id) => (
                  <DockTab
                    key={id}
                    title={BOTTOM_BAR_SECTIONS[id].title}
                    icon={BOTTOM_BAR_SECTIONS[id].icon}
                    selected={current === id}
                    onPress={() => open(BOTTOM_BAR_SECTIONS[id].href)}
                  />
                ))}
                <MenuButton
                  items={moreItems}
                  label="More sections"
                  radius={radius.full}
                  style={{ flex: 1, height: DOCK_HEIGHT, justifyContent: "center" }}
                >
                  <View
                    style={{
                      width: "100%",
                      height: DOCK_HEIGHT,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <DockGlyph icon="square.grid.2x2" selected={moreSelected} />
                  </View>
                </MenuButton>
              </Animated.View>
            </Animated.View>
          </View>
        </Animated.View>

        <Animated.View
          {...search.events}
          style={[search.style, {
            width: DOCK_HEIGHT,
            height: DOCK_HEIGHT,
            borderRadius: radius.full,
            boxShadow: dark
              ? "0 8px 24px #00000055"
              : "0 8px 24px #0000001A",
          }]}
        >
          <Tap
            label="Search threads"
            selected={searchSelected}
            feedback="highlight"
            onPress={() => open({ pathname: "/library", params: { search: "1" } })}
            style={{
              width: DOCK_HEIGHT,
              height: DOCK_HEIGHT,
              borderRadius: radius.full,
              overflow: "hidden",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <GlassSurface scene={scene} />
            <Icon
              name="magnifyingglass"
              size={26}
              color={searchSelected ? colors.accent : colors.ink}
            />
          </Tap>
        </Animated.View>
      </View>
    </View>
  );
}

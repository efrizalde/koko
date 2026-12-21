// The phone bottom bar: a floating glass dock with Home, the reader's first
// enabled sections and Menu on the left, plus a separate Search lens that
// opens the Threads screen's search. Order and hidden sections come from
// Settings › Bottom bar (`state/bottomBar.ts`). The bar only shows on the
// top-level section screens of the phone layout; detail screens, sheets and
// the tablet sidebar keep their own chrome.
import { ActivitySurface } from "../ui/ActivitySurface";
import { DOCK_CLEARANCE, DOCK_HEIGHT, DOCK_MARGIN } from "../ui/dockLayout";
import { LinearGradient } from "expo-linear-gradient";
import { router, useNavigationContainerRef, useGlobalSearchParams, usePathname } from "expo-router";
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
import { glide, useGlassTouch } from "../ui/LiquidLens";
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
import { Icon, Tap, type IconName } from "../ui/primitives";
import { useMaterial } from "../ui/useMaterial";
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
    title: "Limit & usage",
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
  "/menu",
  "/library",
  "/settings",
  "/settings-detail",
  ...Object.keys(SECTION_PATHS),
]);

const DOCK_EDGE = 18;
const DOCK_GAP = 12;
const DOCK_TRACK_PAD = 5;
const DOCK_GLYPH = 24;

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
  const { colors } = useTheme();
  return <Icon name={icon} size={size} color={selected ? colors.prominent : colors.ink} />;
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
      feedback="none"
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
  const floating = pathname !== "/" || paired;
  const navigation = useNavigationContainerRef();
  // A dock press starts a new section. Preserve the existing Home key and
  // scroll position, but discard the previous section and its detail pages.
  function open(href: BottomBarSection["href"]) {
    setActivityDockCollapsed(false);
    const path = typeof href === "string" ? href : href.pathname;
    // Expo wraps the app stack in an internal slot navigator. Target
    // the app stack itself so a tab never replaces the Home anchor.
    const root = navigation.getRootState();
    const state = root.routes[root.index]?.state;
    const home = state?.routes.find(route => route.name === "index");
    if (!state?.key || !home) {
      router.navigate(href as never);
      return;
    }
    const name = path.slice(1);
    if (path === pathname && typeof href === "string") return;
    const params = typeof href === "string" ? undefined : href.params;
    navigation.dispatch({
      type: "RESET",
      target: state.key,
      payload: {
        ...state,
        index: name ? 1 : 0,
        routes: name ? [home, { name, params }] : [home],
      },
    });
  }
  const params = useGlobalSearchParams<{ category?: string }>();
  const { prefs } = useBottomBarPrefs();
  const { colors, dark } = useTheme();
  const { solid } = useMaterial();
  const dockGlass = [
    StyleSheet.absoluteFill,
    !dark && !solid && { borderTopColor: "#8DAFD166" },
  ];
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
    pathname === "/menu" || current === "settings" ||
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
    const x = homeCenter + slot.value * slotWidth - width / 2;
    return { width, transform: [{ translateX: I18nManager.isRTL ? -x : x }] };
  });

  if (regular || !BAR_PATHS.has(pathname)) return null;
  return (
    <View
      pointerEvents="box-none"
      style={{
        ...(floating ? { position: "absolute" as const, left: 0, right: 0, bottom: 0 } : {}),
        paddingTop: DOCK_MARGIN,
        paddingBottom: insets.bottom + DOCK_MARGIN,
        paddingHorizontal: DOCK_EDGE,
        backgroundColor: floating ? "transparent" : colors.background,
      }}
    >
      {floating && (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <LinearGradient
            colors={[`${colors.background}00`, `${colors.background}B8`, colors.background]}
            locations={[0, 0.48, 1]}
            style={{ height: DOCK_CLEARANCE - DOCK_MARGIN, marginTop: DOCK_MARGIN }}
          />
          {/* Finish the fade before Android's system buttons, even in three-button mode. */}
          <View style={{ flex: 1, backgroundColor: colors.background }} />
        </View>
      )}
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
            },
            pillWidth, pill.style,
          ]}
        >
          <View style={{ flex: 1, borderRadius: radius.full, overflow: "hidden" }}>
            <ActivitySurface variant="glass" style={dockGlass} />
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
                    position: "absolute", start: 0, top: 5, bottom: 5, borderRadius: radius.full,
                    backgroundColor: dark ? "#192129BA" : "#FFFFFFAF",
                    borderWidth: 1, borderColor: dark ? "#FFFFFF66" : "#BCD2EE",
                    borderTopColor: dark ? "#FFFFFFBA" : "#BCD2EE",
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
                <DockTab
                  title="Menu"
                  icon="square.grid.2x2"
                  selected={moreSelected}
                  onPress={() => open("/menu")}
                />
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
          }]}
        >
          <Tap
            label="Search threads"
            selected={searchSelected}
            feedback="none"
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
            <ActivitySurface variant="glass" style={dockGlass} />
            <Icon
              name="magnifyingglass"
              size={26}
              color={searchSelected ? colors.prominent : colors.ink}
            />
          </Tap>
        </Animated.View>
      </View>
    </View>
  );
}

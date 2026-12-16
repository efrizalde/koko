// The phone bottom bar: Home and Threads are fixed, the reader's first
// enabled sections sit beside them, and the rest wait in More with
// Settings. Order and hidden sections come from Settings › Bottom bar
// (`state/bottomBar.ts`) and apply as soon as they change. The bar only
// shows on the top-level section screens of the phone layout; detail
// screens, sheets and the tablet sidebar keep their own chrome.
import { router, useGlobalSearchParams, usePathname } from "expo-router";
import { View } from "react-native";
import { useBottomBarPrefs } from "../state/bottomBar";
import {
  bottomBarLayout,
  type BottomBarSectionId,
} from "../state/bottomBarModel";
import { useLayout } from "../state/layout";
import { MenuButton } from "../ui/ActionMenu";
import { ChromeBar } from "../ui/ChromeBar";
import type { MenuItem } from "../ui/menuModel";
import { Icon, T, Tap, type IconName } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";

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

function open(href: BottomBarSection["href"]) {
  router.navigate(href as never);
}

function BarItem({
  title,
  short,
  icon,
  selected,
  onPress,
}: {
  title: string;
  short: string;
  icon: IconName;
  selected: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={title}
      selected={selected}
      feedback="highlight"
      onPress={onPress}
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 2,
        minHeight: 52,
        paddingVertical: space.xs,
        borderRadius: radius.md,
      }}
    >
      <Icon name={icon} size={22} color={selected ? colors.accent : colors.secondary} />
      <T
        variant="caption"
        tone={selected ? "accent" : "secondary"}
        numberOfLines={1}
        style={selected ? { fontWeight: "600" } : undefined}
      >
        {short}
      </T>
    </Tap>
  );
}

export function BottomBar() {
  const { regular } = useLayout();
  const pathname = usePathname();
  const params = useGlobalSearchParams<{ category?: string }>();
  const { prefs } = useBottomBarPrefs();
  const { colors } = useTheme();
  if (regular || !BAR_PATHS.has(pathname)) return null;

  const current: BottomBarSectionId | "home" | "threads" | "settings" =
    pathname === "/"
      ? "home"
      : pathname === "/library"
        ? "threads"
        : pathname === "/settings" ||
            (pathname === "/settings-detail" && params.category !== "usage")
          ? "settings"
          : pathname === "/settings-detail"
            ? "usage"
            : SECTION_PATHS[pathname]!;
  const { bar, overflow } = bottomBarLayout(prefs, current);
  const moreSelected =
    current === "settings" || overflow.includes(current as BottomBarSectionId);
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
      onPress: () => router.navigate("/settings"),
    },
  ];

  return (
    <ChromeBar edge="bottom" style={{ position: "relative" }}>
      <View
        accessibilityRole="tablist"
        accessibilityLabel="Sections"
        style={{
          flexDirection: "row",
          alignItems: "stretch",
          paddingHorizontal: space.sm,
          paddingTop: space.xs,
        }}
      >
        <BarItem
          title="Home"
          short="Home"
          icon="house"
          selected={current === "home"}
          onPress={() => router.navigate("/")}
        />
        <BarItem
          title="Threads"
          short="Threads"
          icon="list.bullet"
          selected={current === "threads"}
          onPress={() => router.navigate("/library")}
        />
        {bar.map((id) => (
          <BarItem
            key={id}
            title={BOTTOM_BAR_SECTIONS[id].title}
            short={BOTTOM_BAR_SECTIONS[id].short}
            icon={BOTTOM_BAR_SECTIONS[id].icon}
            selected={current === id}
            onPress={() => open(BOTTOM_BAR_SECTIONS[id].href)}
          />
        ))}
        <MenuButton
          items={moreItems}
          label="More sections"
          radius={radius.md}
          style={{ flex: 1 }}
        >
          <View
            style={{
              alignItems: "center",
              justifyContent: "center",
              gap: 2,
              minHeight: 52,
              paddingVertical: space.xs,
              borderRadius: radius.md,
            }}
          >
            <Icon name="ellipsis" size={22} color={moreSelected ? colors.accent : colors.secondary} />
            <T
              variant="caption"
              tone={moreSelected ? "accent" : "secondary"}
              numberOfLines={1}
              style={moreSelected ? { fontWeight: "600" } : undefined}
            >
              More
            </T>
          </View>
        </MenuButton>
      </View>
    </ChromeBar>
  );
}

// One compact row under a list's search: the space chip and a project filter.
// Tasks open it as a menu capsule (All projects / Global / one project); Notes
// pass `chips` and get a horizontally scrollable chip row instead, one tap per
// project. Changing the filter swaps the list without motion.
import { useEffect, useRef } from "react";
import { ScrollView, View } from "react-native";
import { isGroupProject } from "../../../../packages/koko-client/src/groups";
import { isFreeChatProject, type Project } from "../state/protocol";
import { useLists } from "../state/useLists";
import { scopeLabel, type ProjectScope } from "../state/scopeModel";
import { useSpaceProjects } from "../state/spaces";
import { MenuButton } from "../ui/ActionMenu";
import type { MenuItem } from "../ui/menuModel";
import { T, Tap } from "../ui/primitives";
import { ProjectDot } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import { SpaceSwitcher, ValueCapsule } from "./Spaces";

/** All projects, then Global and the space's projects, the current one checked. */
export function scopeMenuItems(
  scope: ProjectScope,
  projects: readonly Project[],
  onChange: (scope: ProjectScope) => void,
): MenuItem[] {
  return [
    {
      title: "All",
      inline: true,
      children: [
        { title: "All projects", icon: "square.grid.2x2", checked: scope === "all", onPress: () => onChange("all") },
      ],
    },
    {
      title: "Projects",
      inline: true,
      children: [
        { title: "Global", icon: "network", checked: scope === "global", onPress: () => onChange("global") },
        ...projects.map<MenuItem>((p) => ({
          title: scopeLabel(p.id, projects),
          icon: isGroupProject(p) ? "square.stack.3d.up" : "folder",
          checked: scope === p.id,
          onPress: () => onChange(p.id),
        })),
      ],
    },
  ];
}

export interface ScopeChip {
  id: string;
  label: string;
}

/** One filter chip: short label, project dot, accent tint when chosen. */
function ScopeChipButton({
  chip,
  selected,
  onPress,
  onLayout,
}: {
  chip: ScopeChip;
  selected: boolean;
  onPress: () => void;
  onLayout: (x: number, width: number) => void;
}) {
  const { colors } = useTheme();
  return (
    <View onLayout={(e) => onLayout(e.nativeEvent.layout.x, e.nativeEvent.layout.width)}>
      <Tap
        label={
          chip.id === "all"
            ? "Show all projects"
            : chip.id === "global"
              ? "Show global notes"
              : `Show ${chip.label} notes`
        }
        selected={selected}
        onPress={onPress}
        hitSlop={{ top: 6, bottom: 6 }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: 32,
          minWidth: 0,
          maxWidth: 200,
          paddingHorizontal: space.md,
          borderRadius: radius.full,
          backgroundColor: selected ? colors.accentSoft : colors.raised,
        }}
      >
        {chip.id !== "all" ? (
          <ProjectDot projectId={chip.id === "global" ? null : chip.id} />
        ) : null}
        <T
          variant="subhead"
          tone={selected ? "accent" : "secondary"}
          numberOfLines={1}
          style={{ fontWeight: "600", flexShrink: 1 }}
        >
          {chip.label}
        </T>
      </Tap>
    </View>
  );
}

/** The chip row: scrolls sideways, keeping the chosen chip in view. */
function ScopeChips({
  chips,
  scope,
  onChange,
}: {
  chips: readonly ScopeChip[];
  scope: ProjectScope;
  onChange: (scope: ProjectScope) => void;
}) {
  const scroll = useRef<ScrollView>(null);
  const layouts = useRef(new Map<string, { x: number; width: number }>());
  const viewport = useRef(0);
  const offset = useRef(0);
  // A linked project can sit far down the row: bring its chip into view
  // whenever the choice changes (a tap on a half-seen chip settles it too).
  // Layouts land after the first effect, so layout callbacks retry it.
  const settled = useRef(false);
  const ensureVisible = () => {
    const chip = layouts.current.get(scope);
    if (!chip || !viewport.current) return;
    const animated = settled.current;
    settled.current = true;
    if (chip.x >= offset.current && chip.x + chip.width <= offset.current + viewport.current)
      return;
    // First placement is instant (a linked project starts in view); later
    // taps settle with a short scroll.
    scroll.current?.scrollTo({ x: Math.max(0, chip.x - space.lg), animated });
  };
  useEffect(ensureVisible, [scope, chips]);
  return (
    <ScrollView
      ref={scroll}
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      onLayout={(e) => {
        viewport.current = e.nativeEvent.layout.width;
        ensureVisible();
      }}
      onScroll={(e) => {
        offset.current = e.nativeEvent.contentOffset.x;
      }}
      scrollEventThrottle={16}
      style={{ flex: 1 }}
      contentContainerStyle={{ gap: space.sm, paddingEnd: space.xs }}
    >
      {chips.map((chip) => (
        <ScopeChipButton
          key={chip.id}
          chip={chip}
          selected={scope === chip.id}
          onPress={() => onChange(chip.id)}
          onLayout={(x, width) => {
            layouts.current.set(chip.id, { x, width });
            if (chip.id === scope) ensureVisible();
          }}
        />
      ))}
    </ScrollView>
  );
}

export function ScopeBar({
  scope,
  onChange,
  chips,
}: {
  scope: ProjectScope;
  onChange: (scope: ProjectScope) => void;
  /** Notes: render the filter as scrollable chips instead of a menu capsule. */
  chips?: readonly ScopeChip[];
}) {
  const { projects: all } = useLists(null);
  const inSpace = useSpaceProjects().filter((p) => !isFreeChatProject(p.id));
  // A project a link asked for stays listed even when it lives in another space.
  const linked = scope !== "all" && scope !== "global" && !inSpace.some((p) => p.id === scope)
    ? all.find((p) => p.id === scope)
    : undefined;
  const projects = linked ? [...inSpace, linked] : inSpace;
  const label = scopeLabel(scope, all);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        paddingHorizontal: space.lg,
        paddingTop: space.sm,
        paddingBottom: space.xs,
      }}
    >
      <SpaceSwitcher compact always />
      {chips ? (
        <ScopeChips chips={chips} scope={scope} onChange={onChange} />
      ) : (
        <MenuButton
          items={scopeMenuItems(scope, projects, onChange)}
          title="Show"
          label={`Showing ${label}. Change project`}
          radius={radius.full}
          style={{ flexShrink: 1 }}
        >
          <ValueCapsule
            compact
            label={label}
            leading={
              scope === "all" ? undefined : (
                <View style={{ width: 20, alignItems: "center" }}>
                  <ProjectDot projectId={scope === "global" ? null : scope} />
                </View>
              )
            }
          />
        </MenuButton>
      )}
    </View>
  );
}

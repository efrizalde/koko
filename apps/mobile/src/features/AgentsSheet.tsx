// The Agents sheet: everything a thread started, in one place (ux-thread H2, H6, H9).
//
//   AgentsList          Agents | Processes, running first, status glyph + shared words,
//                       cleaned mono commands. Rendered by the `/agents` sheet, the
//                       full-screen `/tasks` route and the iPad inspector.
//   AgentsCapsule       the bottom-bar entry point ("15 agents · 2 running"), with a
//                       count badge for held messages ("Waiting" when nothing else).
//   RunningProcessesRow a compact transcript row ("3 processes running ›") that opens
//                       the sheet on Processes, so a running thread never lists every
//                       process at once. The transcript lane places it.
//   openAgents          opens the sheet from anywhere.
import { LegendList } from "@legendapp/list/react-native";
import { router } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { agentItems, agentsModel, anyAgentActive, type AgentItem as Item, type AgentRow, type AgentsModel } from "../state/agents";
import type { RuntimeTask, Thread } from "../state/protocol";
import { count } from "../state/format";
import { useChildThreads } from "./ChildThreads";
import { HeldSection, WaitingBadge, useThreadHeld } from "./HeldMessages";
import { InsetGroupItem, ListRow, SectionHeader } from "../ui/List";
import { Empty, Icon, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { Segmented } from "../ui/Segmented";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";

export type AgentsSegment = "agents" | "processes";

/** Opens the Agents sheet for a thread, optionally on one segment. */
export function openAgents(threadId: string, segment?: AgentsSegment) {
  router.push({ pathname: "/agents", params: { threadId, ...(segment ? { segment } : null) } });
}

/**
 * A clock for live elapsed text: once a second while something runs (its elapsed
 * time moves), every 30 s while only finished rows show ("2 min ago"), still otherwise.
 */
function useNow(period: number | null) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!period) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), period);
    return () => clearInterval(timer);
  }, [period]);
  return now;
}

/**
 * The model for a thread's agents and processes. `live` ticks elapsed times;
 * leave it off where only counts are shown (the capsule).
 */
export function useAgents(
  thread: Thread | null | undefined,
  tasks: readonly RuntimeTask[],
  { active = true, live = false } = {},
): AgentsModel & { children: Thread[] } {
  const children = useChildThreads(thread, active);
  const ticking = live && active && (tasks.length > 0 || children.length > 0);
  const now = useNow(ticking ? (anyAgentActive(children, tasks) ? 1000 : 30_000) : null);
  return useMemo(() => ({ ...agentsModel(children, tasks, now), children }), [children, tasks, now]);
}

const sameRow = (a: AgentRow, b: AgentRow) =>
  a.key === b.key &&
  a.title === b.title &&
  a.mono === b.mono &&
  a.subtitle === b.subtitle &&
  a.phase === b.phase &&
  a.active === b.active &&
  a.provider === b.provider;

/**
 * One agent or process. The model is rebuilt every second while something runs, so
 * rows compare what they show: only a row whose elapsed text moved redraws.
 */
const Row = memo(
  function Row({ row, onOpen }: { row: AgentRow; onOpen: (row: AgentRow) => void }) {
    return (
      <ListRow
        title={row.title}
        mono={row.mono}
        subtitle={row.subtitle}
        subtitleLines={1}
        leading={
          <View style={{ width: 28, alignItems: "center", justifyContent: "center" }}>
            <StatusGlyph phase={row.phase} size={18} animated={row.active} />
            {row.provider ? (
              <View style={{ position: "absolute", end: -4, bottom: -4 }}>
                <ProviderMark kind={row.provider} size={11} />
              </View>
            ) : null}
          </View>
        }
        chevron
        label={`Open ${row.title}. ${row.subtitle}`}
        onPress={() => onOpen(row)}
      />
    );
  },
  (a, b) => a.onOpen === b.onOpen && sameRow(a.row, b.row),
);

const itemKey = (item: Item) => item.key;
const itemType = (item: Item) => item.kind;

/**
 * Agents | Processes with Running and Finished groups, as its own virtualized scroll:
 * a thread can start hundreds of processes, and only the rows on screen mount (the
 * sheet opens without building the whole list). `onOpen` defaults to navigating; the
 * sheet passes one that closes itself first.
 */
export function AgentsList({
  threadId,
  model,
  segment,
  onSegment,
  onOpen,
  beforeOpen,
  style,
  contentContainerStyle,
  contentInsetAdjustmentBehavior,
}: {
  threadId: string;
  model: AgentsModel & { children?: readonly Thread[] };
  segment: AgentsSegment;
  onSegment: (segment: AgentsSegment) => void;
  onOpen?: (row: AgentRow) => void;
  /** Runs before a held message's sender is opened (the sheet closes itself). */
  beforeOpen?: () => void;
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
  contentInsetAdjustmentBehavior?: "automatic" | "scrollableAxes" | "never" | "always";
}) {
  // Callers pass a fresh closure each render; rows hold one stable function that reads the latest.
  const latest = useRef({ onOpen, threadId });
  latest.current = { onOpen, threadId };
  const open = useCallback((row: AgentRow) => {
    const { onOpen: custom, threadId: id } = latest.current;
    if (custom) return custom(row);
    if ("thread" in row.target) router.push({ pathname: "/thread/[id]", params: { id: row.target.thread } });
    else router.push({ pathname: "/tasks", params: { threadId: id, taskId: row.target.task } });
  }, []);
  const waiting = useThreadHeld(threadId);
  const rows = segment === "agents" ? model.agents : model.processes;
  const items = useMemo(() => agentItems(rows), [rows]);
  const renderItem = useCallback(
    ({ item }: { item: Item }) =>
      item.kind === "header" ? (
        <SectionHeader title={item.title} count={item.count} inset />
      ) : (
        <InsetGroupItem first={item.first} last={item.last}>
          <Row row={item.row} onOpen={open} />
        </InsetGroupItem>
      ),
    [open],
  );
  const empty = !rows.length && !(segment === "agents" && waiting.held.length);
  return (
    <LegendList
      data={items}
      keyExtractor={itemKey}
      getItemType={itemType}
      renderItem={renderItem}
      estimatedItemSize={64}
      contentInsetAdjustmentBehavior={contentInsetAdjustmentBehavior}
      contentContainerStyle={contentContainerStyle}
      style={[{ flex: 1 }, style]}
      ListHeaderComponent={
        <>
          <Segmented
            label="Show"
            value={segment}
            onChange={onSegment}
            options={[
              { value: "agents", label: `Agents · ${model.agents.length}` },
              { value: "processes", label: `Processes · ${model.processes.length}` },
            ]}
          />
          {/* Held messages wait at the top of Agents: the capsule's badge opens the sheet here. */}
          {segment === "agents" && <HeldSection {...waiting} senders={model.children} beforeOpen={beforeOpen} />}
          {empty && (
            <Empty
              icon={segment === "agents" ? "person.2" : "terminal"}
              title={segment === "agents" ? "No agents yet" : "No processes yet"}
              detail={
                segment === "agents"
                  ? "Agents this thread delegates to or starts appear here."
                  : "Commands the agent runs in the background appear here."
              }
            />
          )}
        </>
      }
    />
  );
}

/** The bottom-bar entry point. 36 pt, sits on the bar's material; `waiting` badges it. */
export function AgentsCapsule({
  label,
  running,
  waiting = 0,
  onPress,
}: {
  label: string;
  running: boolean;
  waiting?: number;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const held = waiting > 0 ? `. ${waiting === 1 ? "1 message waits" : `${waiting} messages wait`} for you` : "";
  return (
    <Tap
      label={`${label}${held}. Open agents and processes`}
      onPress={onPress}
      hitSlop={{ top: 4, bottom: 4 }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        height: 36,
        minHeight: 36,
        paddingHorizontal: space.md,
        borderRadius: radius.full,
        backgroundColor: colors.raised,
      }}
    >
      {/* Always the agents glyph: a half-filled pie here read as a loading
          spinner. Something running adds a small accent dot on its corner. */}
      <View>
        <Icon name="person.2" size={16} color={colors.secondary} />
        {running && (
          <View
            accessible={false}
            style={{
              position: "absolute",
              top: -2,
              end: -3,
              width: 8,
              height: 8,
              borderRadius: 4,
              borderWidth: 1.5,
              borderColor: colors.raised,
              backgroundColor: colors.accent,
            }}
          />
        )}
      </View>
      <T variant="label" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
        {label}
      </T>
      <WaitingBadge count={waiting} />
    </Tap>
  );
}

/**
 * One row standing in for a running thread's live processes ("3 processes
 * running ›"). Finished processes fold into the turn's step group; this row
 * opens the sheet on Processes. Renders nothing when none run.
 */
export function RunningProcessesRow({ threadId, tasks }: { threadId: string; tasks: readonly RuntimeTask[] }) {
  const { colors } = useTheme();
  const running = tasks.filter(
    (task) => task.kind !== "agent" && ["pending", "running", "waiting", "stopping"].includes(task.status),
  ).length;
  if (!running) return null;
  return (
    <Tap
      label={`${count(running, "process", "processes")} running. Open processes`}
      feedback="highlight"
      onPress={() => openAgents(threadId, "processes")}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 36,
        paddingHorizontal: space.sm,
        borderRadius: radius.sm,
        alignSelf: "flex-start",
      }}
    >
      <StatusGlyph phase="working" size={14} animated />
      <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }}>
        {count(running, "process", "processes")} running
      </T>
      <Icon name="chevron.right" size={12} color={colors.muted} />
    </Tap>
  );
}

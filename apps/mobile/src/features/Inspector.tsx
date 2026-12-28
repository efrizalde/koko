import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { DURATION, PANE } from "../components/liquid/motion";
import { type InspectorTab, useLayout } from "../state/layout";
import { useListedThread, useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { Changes } from "./Changes";
import { Files } from "./Files";
import { Terminal } from "./Terminal";
import { AgentsList, useAgents, type AgentsSegment } from "./AgentsSheet";
import { SwarmBoard } from "./SwarmBoard";
import { useSwarm } from "../state/useSwarm";
import { Empty, Icon, IconButton, styles, T, Tap } from "../ui/primitives";
import type { IconName } from "../ui/icons";
import { radius, space, useTheme } from "../ui/theme";
import { PreviewPane } from "./Preview";
import { ThreadNotes } from "./ThreadNotes";
import { ThreadRecap } from "./ThreadRecap";
import { useLists } from "../state/useLists";
import { isFreeChatProject } from "../state/protocol";

const TABS: { key: InspectorTab; label: string; icon: IconName }[] = [
  { key: "changes", label: "Changes", icon: "doc.badge.plus" },
  { key: "files", label: "Files", icon: "folder.badge.gearshape" },
  { key: "terminal", label: "Terminal", icon: "terminal" },
  { key: "preview", label: "Preview", icon: "globe" },
  { key: "tasks", label: "Agents", icon: "person.2" },
  { key: "notes", label: "Notes", icon: "doc.text" },
  { key: "recap", label: "Recap", icon: "doc.text.magnifyingglass" },
];
const SWARM_TAB: { key: InspectorTab; label: string; icon: IconName } = {
  key: "swarm",
  label: "Swarm",
  icon: "person.3",
};
const threadOf = (snapshot: ThreadState) => snapshot.thread;
const tasksOf = (snapshot: ThreadState) => snapshot.tasks;

/** Below this segment width the strip shows icons only (the active tab is named for VoiceOver). */
const LABEL_MIN = 84;

// The right dock, mirroring the desktop RightPanel: a tab strip over Changes / Files /
// Terminal / Preview / Agents / Notes panes (P2-13). Panes are mounted lazily on first visit and
// then kept mounted (toggled by opacity, never unmounted) so the terminal's
// WebView session and each pane's scroll/selection survive tab switches.
function Inspector({ threadId }: { threadId: string }) {
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { inspectorTab, setInspectorTab, closeInspector } = useLayout();
  // Only the record and tasks: the whole snapshot changes every 32 ms while a reply streams.
  const listed = useListedThread(threadId);
  const loaded = useThreadValue(threadId, threadOf);
  const tasks = useThreadValue(threadId, tasksOf);
  const thread = listed ?? loaded;
  // The thread carries its own machine's project id; resolve its logical project.
  const project = thread ? lists.projectOf(thread) : undefined;
  const projectLabel = thread ? lists.projectLabelOf(thread) : undefined;
  const machineName = lists.machineOfThread(threadId)?.name;

  const [seen, setSeen] = useState<Set<InspectorTab>>(
    () => new Set([inspectorTab]),
  );
  useEffect(() => {
    setSeen((prev) =>
      prev.has(inspectorTab) ? prev : new Set(prev).add(inspectorTab),
    );
  }, [inspectorTab]);

  const swarmState = useSwarm(thread, { active: thread?.provider.kind === "antigravity", open: inspectorTab === "swarm" });
  const tabs = swarmState.swarm || inspectorTab === "swarm" ? [...TABS, SWARM_TAB] : TABS;
  const [stripWidth, setStripWidth] = useState(0);
  const seg = stripWidth / tabs.length;
  const labels = seg >= LABEL_MIN;
  const index = Math.max(
    0,
    tabs.findIndex((t) => t.key === inspectorTab),
  );
  const pillX = useSharedValue(0);
  useEffect(() => {
    pillX.value = withSpring(index * seg, PANE);
  }, [index, seg, pillX]);
  const pill = useAnimatedStyle(() => ({
    width: seg,
    transform: [{ translateX: pillX.value }],
  }));

  const agents = useAgents(thread, tasks, { active: inspectorTab === "tasks", live: inspectorTab === "tasks" });
  const [segment, setSegment] = useState<AgentsSegment>("agents");

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: colors.background,
        borderLeftWidth: 0.5,
        borderColor: colors.line,
      }}
    >
      <View
        style={{
          paddingTop: insets.top + 8,
          paddingBottom: 8,
          paddingStart: 10,
          paddingEnd: 6,
          ...styles.line,
          gap: 8,
        }}
      >
        <View
          onLayout={(e) => setStripWidth(e.nativeEvent.layout.width)}
          style={{ flex: 1, height: 38, justifyContent: "center" }}
        >
          {seg > 0 && (
            <Animated.View
              style={[
                {
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  borderRadius: radius.full,
                  backgroundColor: colors.raised,
                },
                pill,
              ]}
            />
          )}
          <View style={{ flexDirection: "row" }}>
            {tabs.map((tab) => {
              const active = tab.key === inspectorTab;
              return (
                <Tap
                  key={tab.key}
                  label={tab.label}
                  selected={active}
                  feedback="none"
                  onPress={() => setInspectorTab(tab.key)}
                  style={{
                    flex: 1,
                    height: 38,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                  }}
                >
                  <Icon
                    name={tab.icon}
                    size={labels ? 15 : 18}
                    color={active ? colors.ink : colors.secondary}
                  />
                  {labels && (
                    <T variant="footnote" tone={active ? "ink" : "secondary"} numberOfLines={1}>
                      {tab.label}
                    </T>
                  )}
                </Tap>
              );
            })}
          </View>
        </View>
        <IconButton
          name="sidebar.trailing"
          label="Hide inspector"
          onPress={closeInspector}
        />
      </View>
      {projectLabel ? (
        <View
          accessible
          accessibilityLabel={
            projectLabel === "Free chat"
              ? `Free chat${machineName ? `, on ${machineName}` : ""}`
              : `Project ${projectLabel}${machineName ? `, on ${machineName}` : ""}`
          }
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderBottomWidth: 0.5,
            borderColor: colors.line,
          }}
        >
          <Icon name="folder" size={13} color={colors.secondary} />
          <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
            {machineName ? `${projectLabel} · ${machineName}` : projectLabel}
          </T>
        </View>
      ) : null}
      <View style={{ flex: 1 }}>
        {tabs.map((tab) => {
          if (!seen.has(tab.key)) return null;
          const active = tab.key === inspectorTab;
          return (
            <View
              key={tab.key}
              // Panes stay mounted; only the active one is visible and interactive.
              // Never conditionally render the terminal away — it would drop its PTY.
              pointerEvents={active ? "auto" : "none"}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                opacity: active ? 1 : 0,
                zIndex: active ? 1 : 0,
              }}
            >
              {tab.key === "changes" && (
                <ScrollView
                  style={{ backgroundColor: colors.grouped }}
                  contentContainerStyle={{ paddingTop: space.sm, paddingBottom: insets.bottom + space.xl }}
                  keyboardShouldPersistTaps="handled"
                >
                  <Changes threadId={threadId} />
                </ScrollView>
              )}
              {tab.key === "preview" && (
                <View style={{ flex: 1, paddingBottom: insets.bottom }}>
                  <PreviewPane threadId={threadId} />
                </View>
              )}
              {tab.key === "notes" && (
                <ScrollView
                  contentContainerStyle={{ padding: space.lg, paddingBottom: insets.bottom + space.xl }}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode="interactive"
                >
                  <ThreadNotes threadId={threadId} />
                </ScrollView>
              )}
              {tab.key === "recap" && (
                <ScrollView
                  contentContainerStyle={{ padding: space.lg, paddingBottom: insets.bottom + space.xl }}
                  keyboardShouldPersistTaps="handled"
                >
                  <ThreadRecap threadId={threadId} active={active} />
                </ScrollView>
              )}
              {tab.key === "files" &&
                (project ? (
                  <Files project={project} threadId={threadId} active={active} />
                ) : (
                  <View style={{ padding: 16 }}>
                    {thread && !isFreeChatProject(thread.project_id) ? (
                      <Empty
                        icon="folder"
                        title="Project unavailable"
                        detail="This thread's project has not loaded yet."
                      />
                    ) : (
                      <Empty
                        icon="folder"
                        title="No project"
                        detail="This thread is not attached to a project folder."
                      />
                    )}
                  </View>
                ))}
              {tab.key === "terminal" && (
                <Terminal threadId={threadId} embedded />
              )}
              {tab.key === "tasks" && (
                <AgentsList
                  threadId={threadId}
                  model={agents}
                  segment={segment}
                  onSegment={setSegment}
                  contentContainerStyle={{
                    padding: 16,
                    paddingBottom: insets.bottom + 24,
                  }}
                />
              )}
              {tab.key === "swarm" && (
                <SwarmBoard
                  threadId={threadId}
                  contentContainerStyle={{
                    padding: 16,
                    paddingBottom: insets.bottom + 24,
                  }}
                />
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}

// The column on wide layouts (ux-thread M11). The inspector is an absolute layer that
// slides with translateX on the PANE spring; the conversation's width changes once —
// as the inspector starts to open, and after it has finished closing — so the
// transcript and its Markdown never re-lay-out on every frame. The inspector is
// mounted on first open and then kept mounted so reopening (and any running
// terminal) is instant.
export function InspectorColumn({ threadId }: { threadId: string }) {
  const { wide, inspectorOpen, inspectorWidth } = useLayout();
  const reduced = useReducedMotion();
  const shown = wide && inspectorOpen;
  const opened = useRef(false);
  if (shown) opened.current = true;
  const [committed, setCommitted] = useState(shown);
  const progress = useSharedValue(shown ? 1 : 0);
  useEffect(() => {
    if (shown) setCommitted(true);
    const done = (finished?: boolean) => {
      "worklet";
      if (finished && !shown) scheduleOnRN(setCommitted, false);
    };
    progress.value = reduced
      ? withTiming(shown ? 1 : 0, { duration: DURATION.enter }, done)
      : withSpring(shown ? 1 : 0, PANE, done);
  }, [shown, progress, reduced]);
  const content = useAnimatedStyle(() =>
    reduced
      ? { opacity: progress.value }
      : { transform: [{ translateX: (1 - progress.value) * inspectorWidth }] },
  );
  return (
    <View style={{ width: committed ? inspectorWidth : 0, overflow: "hidden" }}>
      {opened.current ? (
        <Animated.View
          pointerEvents={shown ? "auto" : "none"}
          style={[{ position: "absolute", top: 0, bottom: 0, end: 0, width: inspectorWidth }, content]}
        >
          <Inspector threadId={threadId} />
        </Animated.View>
      ) : null}
    </View>
  );
}

import { router } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  ScrollView,
  TextInput,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle, Ellipse, Path, Rect } from "react-native-svg";
import {
  clipConstellationEdge,
  computeConstellationLayout,
  deriveSwarmEdges,
  deriveWorkstreamProgress,
  filterSwarmMessages,
  formatAttentionKind,
  formatSwarmSteerPrompt,
  pluralizeSwarmUnit,
  sortSwarmMembers,
  swarmMemberCounts,
  swarmStatusSummary,
} from "../../../../packages/koko-client/src/swarm";
import { sendFollowUp } from "../state/followUp";
import type { SwarmMember, SwarmMessage, ThreadSwarmSnapshot } from "../state/protocol";
import { collapsedText } from "../state/rowPreview";
import { useListedThread, useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { useSwarm } from "../state/useSwarm";
import { InsetGroup, InsetGroupItem, ListRow, SectionHeader } from "../ui/List";
import { useLoadingMotion } from "../ui/MagicLoading";
import { Markdown } from "../ui/Markdown";
import { Empty, ErrorBanner, Icon, IconButton, T, Tap } from "../ui/primitives";
import { Segmented } from "../ui/Segmented";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";

const AnimatedRect = Animated.createAnimatedComponent(Rect);

// Scroll room under the last card so it clears the steer bar at scroll end,
// whichever caller padded the content.
const STEER_CLEARANCE = 72;

export type SwarmSegment = "overview" | "members" | "board";

const threadOf = (snapshot: ThreadState) => snapshot.thread;

export function openSwarm(threadId: string) {
  router.push({ pathname: "/swarm", params: { threadId } });
}

/**
 * One glyph per role and state, matching the desktop constellation: people
 * for the coordinator hub, a clock for a waiting worker, the working star
 * while running, and the stopped or failed marks. Waiting members never
 * share one mark across roles.
 */
function SwarmMemberGlyph({
  member,
  hub,
  size,
}: {
  member: SwarmMember;
  hub: boolean;
  size: number;
}) {
  const { colors } = useTheme();
  if (member.failure) return <StatusGlyph phase="failed" size={size} />;
  if (member.status === "working")
    return <StatusGlyph phase="working" size={size} animated />;
  if (member.status === "killed") return <StatusGlyph phase="stopped" size={size} />;
  if (hub) return <Icon name="person.2" size={size} color={colors.ink} />;
  return <Icon name="clock" size={size} color={colors.secondary} />;
}

export function SwarmCapsule({
  label,
  working,
  onPress,
}: {
  label: string;
  working: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={`${label}. Open swarm board`}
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
        backgroundColor: working ? colors.accentSoft : colors.raised,
      }}
    >
      <View>
        <Icon name="person.3" size={16} color={working ? colors.accent : colors.secondary} />
        {working && (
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
              borderColor: colors.accentSoft,
              backgroundColor: colors.positive,
            }}
          />
        )}
      </View>
      <T
        variant="label"
        numberOfLines={1}
        style={{ fontVariant: ["tabular-nums"], color: working ? colors.accent : colors.ink }}
      >
        {label}
      </T>
    </Tap>
  );
}

export function SwarmBoard({
  threadId,
  beforeOpen,
  style,
  contentContainerStyle,
  contentInsetAdjustmentBehavior,
}: {
  threadId: string;
  beforeOpen?: () => void;
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
  contentInsetAdjustmentBehavior?: "automatic" | "scrollableAxes" | "never" | "always";
}) {
  const { colors } = useTheme();
  const listed = useListedThread(threadId);
  const loadedThread = useThreadValue(threadId, threadOf);
  const thread = listed ?? loadedThread;
  const { swarm, loaded, error, supported, refresh } = useSwarm(thread, { active: true, open: true });
  const [segment, setSegment] = useState<SwarmSegment>("overview");
  const [showKilled, setShowKilled] = useState(false);
  const [channel, setChannel] = useState("");
  const [selectedMember, setSelectedMember] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const counts = useMemo(() => swarmMemberCounts(swarm), [swarm]);
  const summary = useMemo(() => swarmStatusSummary(swarm), [swarm]);

  const openThread = (targetId: string) => {
    beforeOpen?.();
    router.push({ pathname: "/thread/[id]", params: { id: targetId } });
  };

  const chosenMember = selectedMember
    ? (swarm?.members ?? []).find((member) => member.name === selectedMember) ?? null
    : null;

  return (
    <View style={[{ flex: 1 }, style]}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={[contentContainerStyle, { paddingBottom: STEER_CLEARANCE }]}
        contentInsetAdjustmentBehavior={contentInsetAdjustmentBehavior}
        keyboardShouldPersistTaps="handled"
      >
        {error ? <ErrorBanner error={error} onRetry={refresh} /> : null}
        {!supported ? (
          <Empty
            icon="person.3"
            title="Swarm unavailable"
            detail="Update this machine's daemon to inspect Antigravity swarms on mobile."
          />
        ) : !loaded && !swarm ? (
          <Empty icon="person.3" title="Loading swarm" detail="Reading the latest board state." />
        ) : !swarm ? (
          <Empty
            icon="person.3"
            title="No swarm yet"
            detail="Run /swarm in this Antigravity thread to coordinate workers and view the live board here."
          />
        ) : (
          <View style={{ gap: space.md, paddingBottom: space.md }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <View style={{ flex: 1, gap: 2 }}>
                <T variant="headline" numberOfLines={1}>
                  {swarm.title || "Swarm"}
                </T>
                <T variant="footnote" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
                  {summary}
                </T>
              </View>
              <IconButton name="arrow.clockwise" label="Refresh swarm board" onPress={refresh} />
            </View>

            <SwarmConstellationCard
              swarm={swarm}
              showKilled={showKilled}
              selectedMember={selectedMember}
              onSelectMember={setSelectedMember}
            />

            {chosenMember ? (
              <SelectedMemberCard
                ownerId={threadId}
                member={chosenMember}
                onClear={() => setSelectedMember(null)}
                onOpenThread={openThread}
                onFilterBoard={() => setSegment("board")}
              />
            ) : null}

            <Segmented
              label="Swarm view"
              value={segment}
              onChange={setSegment}
              options={[
                { value: "overview", label: "Overview" },
                { value: "members", label: counts.live ? `Members · ${counts.live}` : "Members" },
                { value: "board", label: swarm.messages?.length ? `Board · ${swarm.messages.length}` : "Board" },
              ]}
            />
            {segment === "overview" && (
              <OverviewSection
                ownerId={threadId}
                swarm={swarm}
                onOpenThread={openThread}
                onSelectMember={setSelectedMember}
              />
            )}
            {segment === "members" && (
              <MembersSection
                ownerId={threadId}
                members={swarm.members ?? []}
                showKilled={showKilled}
                selectedMember={selectedMember}
                onSelectMember={setSelectedMember}
                onToggleKilled={() => setShowKilled((prev) => !prev)}
                onOpenThread={openThread}
              />
            )}
            {segment === "board" && (
              <BoardSection
                swarm={swarm}
                channel={channel}
                memberFilter={selectedMember ?? ""}
                query={query}
                onChannel={setChannel}
                onMember={(name) => setSelectedMember(name || null)}
                onQuery={setQuery}
                tintColor={colors.raised}
              />
            )}
          </View>
        )}
      </ScrollView>
      {supported && swarm ? (
        <QuickSteerBar
          ownerId={threadId}
          targetMember={selectedMember}
          onClearTarget={() => setSelectedMember(null)}
          onSent={refresh}
        />
      ) : null}
    </View>
  );
}

function PulseAura({
  cx,
  cy,
  width,
  height,
  rx,
  color,
  delayMs = 0,
}: {
  cx: number;
  cy: number;
  width: number;
  height: number;
  rx: number;
  color: string;
  delayMs?: number;
}) {
  const moving = useLoadingMotion(true);
  const progress = useSharedValue(0);

  useEffect(() => {
    if (!moving) {
      progress.set(0);
      return;
    }
    const start = () => {
      progress.value = withRepeat(
        withTiming(1, { duration: 1650, easing: Easing.out(Easing.quad) }),
        -1,
        false,
      );
    };
    const timer = delayMs > 0 ? setTimeout(start, delayMs) : null;
    if (delayMs === 0) start();
    return () => {
      if (timer) clearTimeout(timer);
      cancelAnimation(progress);
    };
  }, [moving, progress, delayMs]);

  const animatedProps = useAnimatedProps(() => {
    const pad = 3 + progress.value * 9;
    return {
      x: cx - width / 2 - pad,
      y: cy - height / 2 - pad,
      width: width + pad * 2,
      height: height + pad * 2,
      rx: rx + pad,
      ry: rx + pad,
      strokeOpacity: moving ? (1 - progress.value) * 0.55 : 0.35,
    };
  });

  return (
    <AnimatedRect
      x={cx - width / 2 - 3}
      y={cy - height / 2 - 3}
      width={width + 6}
      height={height + 6}
      rx={rx + 3}
      ry={rx + 3}
      fill="none"
      stroke={color}
      strokeWidth={1.4}
      animatedProps={animatedProps}
    />
  );
}

function SwarmConstellationCard({
  swarm,
  showKilled,
  selectedMember,
  onSelectMember,
}: {
  swarm: ThreadSwarmSnapshot;
  showKilled: boolean;
  selectedMember: string | null;
  onSelectMember: (name: string | null) => void;
}) {
  const { colors } = useTheme();
  const [width, setWidth] = useState(340);
  const height = 196;
  const pillW = 116;
  const pillH = 34;
  const mobilePillWidth = (name: string) => Math.round(Math.min(pillW, Math.max(58, name.length * 7.5 + 40)));

  const onLayout = (event: LayoutChangeEvent) => {
    const next = Math.max(240, Math.round(event.nativeEvent.layout.width));
    if (Math.abs(next - width) >= 2) setWidth(next);
  };

  const layout = useMemo(
    () =>
      computeConstellationLayout(swarm.members ?? [], width, height, {
        showKilled,
        padX: Math.ceil(pillW / 2) + 8,
        padY: Math.ceil(pillH / 2) + 10,
      }),
    [swarm.members, width, showKilled],
  );
  const nodeMap = useMemo(() => new Map(layout.nodes.map((node) => [node.member.name, node])), [layout.nodes]);
  const visibleNames = useMemo(() => new Set(layout.nodes.map((node) => node.member.name)), [layout.nodes]);
  const edges = useMemo(() => deriveSwarmEdges(swarm, visibleNames), [swarm, visibleNames]);

  const neighbors = useMemo(() => {
    const set = new Set<string>();
    if (!selectedMember) return set;
    set.add(selectedMember);
    for (const edge of edges) {
      if (edge.from === selectedMember) set.add(edge.to);
      if (edge.to === selectedMember) set.add(edge.from);
    }
    return set;
  }, [edges, selectedMember]);

  return (
    <View
      onLayout={onLayout}
      style={{
        width: "100%",
        height,
        borderRadius: radius.md,
        backgroundColor: colors.surface,
        borderWidth: 1,
        borderColor: colors.line,
        overflow: "hidden",
      }}
    >
      <Svg width={width} height={height} style={{ position: "absolute", top: 0, left: 0 }}>
        <Ellipse
          cx={layout.cx}
          cy={layout.cy}
          rx={layout.rx}
          ry={layout.ry}
          fill="none"
          stroke={colors.line}
          strokeWidth={1}
          strokeDasharray="2 5"
        />
        <Ellipse
          cx={layout.cx}
          cy={layout.cy}
          rx={Math.max(24, layout.rx * 0.54)}
          ry={Math.max(18, layout.ry * 0.54)}
          fill="none"
          stroke={colors.line}
          strokeWidth={0.8}
        />
        {edges.map((edge, idx) => {
          const from = nodeMap.get(edge.from);
          const to = nodeMap.get(edge.to);
          if (!from || !to) return null;
          const clipped = clipConstellationEdge(from, to, {
            cx: layout.cx,
            cy: layout.cy,
            pillWidth: pillW,
            fromWidth: mobilePillWidth(edge.from),
            toWidth: mobilePillWidth(edge.to),
            pillHeight: pillH,
            gap: 5,
            index: idx,
            betweenWorkers: !from.isHub && !to.isHub,
          });
          const focused =
            (selectedMember && (edge.from === selectedMember || edge.to === selectedMember)) ||
            (!selectedMember && (edge.recent || edge.kind === "handoff"));
          const strokeColor = focused ? colors.accent : colors.line;
          return (
            <Path
              key={edge.id}
              d={`M${clipped.start.x.toFixed(1)} ${clipped.start.y.toFixed(1)} Q${clipped.ctrl.x.toFixed(1)} ${clipped.ctrl.y.toFixed(1)} ${clipped.end.x.toFixed(1)} ${clipped.end.y.toFixed(1)}`}
              fill="none"
              stroke={strokeColor}
              strokeOpacity={focused ? 0.65 : 0.9}
              strokeWidth={focused ? 1.6 : 1.1}
              strokeLinecap="round"
            />
          );
        })}
        {edges.map((edge, idx) => {
          const from = nodeMap.get(edge.from);
          const to = nodeMap.get(edge.to);
          if (!from || !to) return null;
          const focused =
            (selectedMember && (edge.from === selectedMember || edge.to === selectedMember)) ||
            (!selectedMember && (edge.recent || edge.kind === "handoff"));
          if (!focused) return null;
          const clipped = clipConstellationEdge(from, to, {
            cx: layout.cx,
            cy: layout.cy,
            pillWidth: pillW,
            fromWidth: mobilePillWidth(edge.from),
            toWidth: mobilePillWidth(edge.to),
            pillHeight: pillH,
            gap: 5,
            index: idx,
            betweenWorkers: !from.isHub && !to.isHub,
          });
          return [
            <Circle key={`${edge.id}-s`} cx={clipped.start.x} cy={clipped.start.y} r={2} fill={colors.accent} fillOpacity={0.75} />,
            <Circle key={`${edge.id}-e`} cx={clipped.end.x} cy={clipped.end.y} r={2} fill={colors.accent} fillOpacity={0.75} />,
          ];
        })}
        {layout.nodes
          .filter((node) => node.member.status === "working")
          .map((node) => (
            <PulseAura
              key={`pulse-${node.member.name}`}
              cx={node.x}
              cy={node.y}
              width={mobilePillWidth(node.member.name)}
              height={pillH}
              rx={pillH / 2}
              color={colors.accent}
            />
          ))}
      </Svg>

      {layout.nodes.map((node) => {
        const selected = selectedMember === node.member.name;
        const dimmed = !!selectedMember && !neighbors.has(node.member.name);
        const nodePillW = mobilePillWidth(node.member.name);
        return (
          <Tap
            key={node.member.conversation_id || node.member.name}
            label={`${node.member.name}, ${node.member.status}`}
            selected={selected}
            hitSlop={{ top: 5, bottom: 5, left: 4, right: 4 }}
            onPress={() => onSelectMember(selected ? null : node.member.name)}
            style={{
              position: "absolute",
              left: Math.round(node.x - nodePillW / 2),
              top: Math.round(node.y - pillH / 2),
              width: nodePillW,
              height: pillH,
              minHeight: pillH,
              paddingHorizontal: 8,
              borderRadius: radius.full,
              borderWidth: 1,
              borderColor: node.member.failure
                ? colors.negative
                : selected || node.member.status === "working"
                  ? colors.accent
                  : colors.line,
              backgroundColor: selected
                ? colors.accentSoft
                : node.isHub
                  ? colors.raised
                  : colors.surface,
              opacity: dimmed ? 0.55 : node.member.status === "killed" ? 0.65 : 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
            }}
          >
            <SwarmMemberGlyph member={node.member} hub={node.isHub} size={14} />
            <T
              variant="footnote"
              numberOfLines={1}
              style={{ flex: 1, fontWeight: "600", color: selected ? colors.accent : colors.ink }}
            >
              {node.member.name}
            </T>
          </Tap>
        );
      })}
    </View>
  );
}

function SelectedMemberCard({
  ownerId,
  member,
  onClear,
  onOpenThread,
  onFilterBoard,
}: {
  ownerId: string;
  member: SwarmMember;
  onClear: () => void;
  onOpenThread: (threadId: string) => void;
  onFilterBoard: () => void;
}) {
  const { colors } = useTheme();
  const target = member.thread_id && member.thread_id !== ownerId ? member.thread_id : null;
  const meta = [
    member.role,
    member.model,
    member.steps ? pluralizeSwarmUnit(member.steps, "step") : null,
    member.posts ? pluralizeSwarmUnit(member.posts, "post") : null,
    member.unread ? `${member.unread} unread` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View
      style={{
        borderRadius: radius.md,
        padding: space.md,
        gap: space.xs,
        backgroundColor: colors.surface,
        borderWidth: 1,
        borderColor: member.failure ? colors.negative : colors.accent,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <T variant="label" numberOfLines={1} style={{ flex: 1 }}>
          {member.name}
        </T>
        <T variant="footnote" tone="secondary">
          {member.failure ? member.failure.kind : member.status}
        </T>
        <IconButton name="xmark" label="Clear selected member" onPress={onClear} />
      </View>
      {meta ? (
        <T variant="footnote" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
          {meta}
        </T>
      ) : null}
      {member.activity ? <T variant="footnote">{member.activity}</T> : null}
      {member.failure ? (
        <T variant="footnote" style={{ color: colors.negative }}>
          {member.failure.text}
        </T>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingTop: 4 }}>
        {target ? (
          <Tap
            label={`Open ${member.name} thread`}
            onPress={() => onOpenThread(target)}
            style={{
              height: 32,
              paddingHorizontal: space.md,
              borderRadius: radius.full,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.accentSoft,
            }}
          >
            <T variant="footnote" tone="accent" style={{ fontWeight: "600" }}>
              Open thread
            </T>
          </Tap>
        ) : null}
        <Tap
          label={`Filter board by ${member.name}`}
          onPress={onFilterBoard}
          style={{
            height: 32,
            paddingHorizontal: space.md,
            borderRadius: radius.full,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.raised,
          }}
        >
          <T variant="footnote" tone="secondary">
            Filter board
          </T>
        </Tap>
      </View>
    </View>
  );
}

function OverviewSection({
  ownerId,
  swarm,
  onOpenThread,
  onSelectMember,
}: {
  ownerId: string;
  swarm: ThreadSwarmSnapshot;
  onOpenThread: (threadId: string) => void;
  onSelectMember: (name: string) => void;
}) {
  const { colors } = useTheme();
  const attention = swarm.attention ?? [];
  const goal = swarm.plan?.goal;
  const overview = swarm.overview;
  const workstreams = overview?.workstreams ?? [];
  const milestones = overview?.milestones ?? [];
  const risks = overview?.risks ?? [];
  const tracks = swarm.plan?.threads ?? [];

  if (!attention.length && !goal && !overview?.headline && !workstreams.length && !milestones.length && !risks.length && !tracks.length) {
    return (
      <Empty
        icon="person.3"
        title="Overview is quiet"
        detail="Goals, alerts, workstreams, and milestones appear here as the swarm reports them."
      />
    );
  }

  return (
    <View style={{ gap: space.md }}>
      {attention.length > 0 && (
        <View>
          <SectionHeader title="Attention" count={attention.length} inset />
          <InsetGroup>
            {attention.map((item, index) => {
              const severe = item.kind === "error" || item.kind === "quota" || item.kind === "failure";
              const target = item.thread_id && item.thread_id !== ownerId ? item.thread_id : null;
              return (
                <InsetGroupItem key={item.id} first={index === 0} last={index === attention.length - 1}>
                  <ListRow
                    title={item.text}
                    subtitle={[formatAttentionKind(item.kind), item.member, item.detail].filter(Boolean).join(" · ")}
                    subtitleLines={2}
                    leading={
                      <Icon
                        name={severe ? "exclamationmark.circle" : "exclamationmark.triangle"}
                        size={18}
                        color={severe ? colors.negative : colors.warning}
                      />
                    }
                    chevron={!!target}
                    onPress={target ? () => onOpenThread(target) : item.member ? () => onSelectMember(item.member!) : undefined}
                  />
                </InsetGroupItem>
              );
            })}
          </InsetGroup>
        </View>
      )}
      {(goal || overview?.headline) && (
        <View>
          <SectionHeader title="Goal" inset />
          <InsetGroup>
            <InsetGroupItem first last>
              <ListRow
                title={goal?.title || overview?.headline || ""}
                subtitle={goal?.line || (goal?.title ? overview?.headline : overview?.phase_label)}
                subtitleLines={4}
              />
            </InsetGroupItem>
          </InsetGroup>
        </View>
      )}
      {workstreams.length > 0 && (
        <View>
          <SectionHeader title="Workstreams" count={workstreams.length} inset />
          <InsetGroup>
            {workstreams.map((stream, index) => {
              const progress = deriveWorkstreamProgress(stream, swarm.members ?? []);
              const fill =
                progress.tone === "done"
                  ? colors.positive
                  : progress.tone === "blocked"
                    ? colors.warning
                    : progress.tone === "active"
                      ? colors.accent
                      : colors.muted;
              return (
                <InsetGroupItem key={stream.id} first={index === 0} last={index === workstreams.length - 1}>
                  <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: 6 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <T variant="label" numberOfLines={1} style={{ flex: 1 }}>
                        {stream.title}
                      </T>
                      <T variant="footnote" tone="secondary">
                        {progress.label}
                      </T>
                    </View>
                    <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.raised, overflow: "hidden" }}>
                      <View style={{ width: `${Math.round(progress.ratio * 100)}%`, height: 4, borderRadius: 2, backgroundColor: fill }} />
                    </View>
                    {stream.note ? (
                      <T variant="footnote" tone="secondary" numberOfLines={2}>
                        {stream.note}
                      </T>
                    ) : null}
                    {stream.owners?.length ? (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {stream.owners.map((owner) => (
                          <Tap
                            key={owner}
                            label={`Focus ${owner}`}
                            onPress={() => onSelectMember(owner)}
                            style={{
                              height: 24,
                              paddingHorizontal: 8,
                              borderRadius: radius.full,
                              backgroundColor: colors.raised,
                              justifyContent: "center",
                            }}
                          >
                            <T variant="footnote" tone="secondary">{`@${owner}`}</T>
                          </Tap>
                        ))}
                      </View>
                    ) : null}
                  </View>
                </InsetGroupItem>
              );
            })}
          </InsetGroup>
        </View>
      )}
      {workstreams.length === 0 && tracks.length > 0 && (
        <View>
          <SectionHeader title="Tracks" count={tracks.length} inset />
          <InsetGroup>
            {tracks.map((track, index) => (
              <InsetGroupItem key={track.id} first={index === 0} last={index === tracks.length - 1}>
                <ListRow
                  title={track.title}
                  subtitle={[track.goal, track.tasks?.join(", ")].filter(Boolean).join(" · ")}
                  subtitleLines={2}
                />
              </InsetGroupItem>
            ))}
          </InsetGroup>
        </View>
      )}
      {milestones.length > 0 && (
        <View>
          <SectionHeader title="Milestones" count={milestones.length} inset />
          <InsetGroup>
            {milestones.map((item, index) => (
              <InsetGroupItem key={item.id} first={index === 0} last={index === milestones.length - 1}>
                <ListRow
                  title={item.text}
                  leading={<Icon name="checkmark.circle.fill" size={16} color={colors.positive} />}
                />
              </InsetGroupItem>
            ))}
          </InsetGroup>
        </View>
      )}
      {risks.length > 0 && (
        <View>
          <SectionHeader title="Risks" count={risks.length} inset />
          <InsetGroup>
            {risks.map((item, index) => (
              <InsetGroupItem key={item.id} first={index === 0} last={index === risks.length - 1}>
                <ListRow
                  title={item.text}
                  leading={<Icon name="exclamationmark.triangle" size={16} color={colors.warning} />}
                />
              </InsetGroupItem>
            ))}
          </InsetGroup>
        </View>
      )}
    </View>
  );
}

function MembersSection({
  ownerId,
  members,
  showKilled,
  selectedMember,
  onSelectMember,
  onToggleKilled,
  onOpenThread,
}: {
  ownerId: string;
  members: readonly SwarmMember[];
  showKilled: boolean;
  selectedMember: string | null;
  onSelectMember: (name: string | null) => void;
  onToggleKilled: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  const sorted = useMemo(() => sortSwarmMembers(members), [members]);
  const killedCount = sorted.filter((member) => member.status === "killed").length;
  const visible = showKilled ? sorted : sorted.filter((member) => member.status !== "killed");

  return (
    <View style={{ gap: space.sm }}>
      {killedCount > 0 && (
        <Tap
          label={showKilled ? "Hide stopped members" : "Show stopped members"}
          onPress={onToggleKilled}
          style={{ alignSelf: "flex-end", paddingHorizontal: space.sm, paddingVertical: 6 }}
        >
          <T variant="footnote" tone="accent">
            {showKilled ? `Hide stopped (${killedCount})` : `Show stopped (${killedCount})`}
          </T>
        </Tap>
      )}
      {visible.length === 0 ? (
        <Empty
          icon="person.2"
          title="No active members"
          detail={killedCount > 0 ? "Show stopped workers to inspect finished members." : "Workers appear here once added to the swarm."}
        />
      ) : (
        <InsetGroup>
          {visible.map((member, index) => {
            const target = member.thread_id && member.thread_id !== ownerId ? member.thread_id : null;
            const meta = [
              member.role,
              member.model,
              member.workspace_mode,
              member.steps ? pluralizeSwarmUnit(member.steps, "step") : null,
              member.posts ? pluralizeSwarmUnit(member.posts, "post") : null,
              member.unread ? `${member.unread} unread` : null,
              member.activity,
              member.failure?.text,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <InsetGroupItem key={member.conversation_id || member.name} first={index === 0} last={index === visible.length - 1}>
                <ListRow
                  title={member.name}
                  subtitle={meta}
                  subtitleLines={2}
                  leading={
                    <SwarmMemberGlyph
                      member={member}
                      hub={member.role.toLowerCase() === "coordinator"}
                      size={18}
                    />
                  }
                  chevron={!!target}
                  onPress={
                    target
                      ? () => onOpenThread(target)
                      : () => onSelectMember(selectedMember === member.name ? null : member.name)
                  }
                />
              </InsetGroupItem>
            );
          })}
        </InsetGroup>
      )}
    </View>
  );
}

function BoardSection({
  swarm,
  channel,
  memberFilter,
  query,
  onChannel,
  onMember,
  onQuery,
  tintColor,
}: {
  swarm: ThreadSwarmSnapshot;
  channel: string;
  memberFilter: string;
  query: string;
  onChannel: (value: string) => void;
  onMember: (value: string) => void;
  onQuery: (value: string) => void;
  tintColor: string;
}) {
  const { colors } = useTheme();
  const channels = swarm.channels ?? [];
  const members = swarm.members ?? [];
  const messages = useMemo(
    () => filterSwarmMessages(swarm.messages ?? [], { channel, member: memberFilter, query }).slice().reverse(),
    [swarm.messages, channel, memberFilter, query],
  );

  return (
    <View style={{ gap: space.sm }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.md,
          height: 38,
          borderRadius: radius.md,
          backgroundColor: tintColor,
        }}
      >
        <Icon name="magnifyingglass" size={16} color={colors.secondary} />
        <TextInput
          value={query}
          onChangeText={onQuery}
          placeholder="Search board messages"
          placeholderTextColor={colors.muted}
          style={{ flex: 1, color: colors.ink, fontSize: 15, paddingVertical: 0 }}
        />
        {query ? <IconButton name="xmark" label="Clear search" onPress={() => onQuery("")} /> : null}
      </View>
      {channels.length > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
          <FilterChip label="All channels" active={!channel} onPress={() => onChannel("")} />
          {channels.map((ch) => (
            <FilterChip
              key={ch.name}
              label={`#${ch.name}`}
              active={channel === ch.name}
              onPress={() => onChannel(channel === ch.name ? "" : ch.name)}
            />
          ))}
        </ScrollView>
      )}
      {members.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
          <FilterChip label="Anyone" active={!memberFilter} onPress={() => onMember("")} />
          {members.map((m) => (
            <FilterChip
              key={m.name}
              label={`@${m.name}`}
              active={memberFilter === m.name}
              onPress={() => onMember(memberFilter === m.name ? "" : m.name)}
            />
          ))}
        </ScrollView>
      )}
      {messages.length === 0 ? (
        <Empty
          icon="person.3"
          title="No matching posts"
          detail="Adjust the filters or wait for workers to post to the board."
        />
      ) : (
        <View style={{ gap: space.sm }}>
          {messages.map((message) => (
            <MessageCard
              key={message.seq}
              message={message}
              onSelectMember={(name) => onMember(memberFilter === name ? "" : name)}
            />
          ))}
        </View>
      )}
    </View>
  );
}

function FilterChip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      selected={active}
      onPress={onPress}
      style={{
        height: 30,
        paddingHorizontal: space.md,
        borderRadius: radius.full,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: active ? colors.accent : colors.raised,
      }}
    >
      <T variant="footnote" tone={active ? "onAccent" : "secondary"}>
        {label}
      </T>
    </Tap>
  );
}

function MessageCard({
  message,
  onSelectMember,
}: {
  message: SwarmMessage;
  onSelectMember: (name: string) => void;
}) {
  const { colors } = useTheme();
  const collapsed = collapsedText(message.text, 320, 10);
  const isLong = collapsed !== null;
  const [expanded, setExpanded] = useState(!isLong);
  const shownText = collapsed !== null && !expanded ? collapsed : message.text;
  const mentions = message.mentions ?? [];

  return (
    <View
      style={{
        borderRadius: radius.md,
        padding: space.md,
        gap: space.xs,
        backgroundColor: colors.surface,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <Tap label={`Filter by ${message.agent}`} onPress={() => onSelectMember(message.agent)}>
          <T variant="label" numberOfLines={1}>
            {message.agent}
          </T>
        </Tap>
        <T variant="footnote" tone="secondary">
          {`#${message.channel}`}
        </T>
        {message.kind ? (
          <T variant="footnote" tone="muted">
            {message.kind}
          </T>
        ) : null}
        <View style={{ flex: 1 }} />
        <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
          {`#${message.seq}`}
        </T>
      </View>
      <Markdown text={shownText} settled />
      {isLong && (
        <Tap
          label={expanded ? "Show less" : "Show more"}
          onPress={() => setExpanded((prev) => !prev)}
          style={{ alignSelf: "flex-start", paddingVertical: 4 }}
        >
          <T variant="footnote" tone="accent">
            {expanded ? "Show less" : "Show more"}
          </T>
        </Tap>
      )}
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        {mentions.map((mention) => (
          <Tap
            key={mention}
            label={`Filter by ${mention}`}
            onPress={() => onSelectMember(mention)}
            style={{
              height: 22,
              paddingHorizontal: 8,
              borderRadius: radius.full,
              backgroundColor: colors.raised,
              justifyContent: "center",
            }}
          >
            <T variant="footnote" tone="secondary">{`@${mention}`}</T>
          </Tap>
        ))}
        <View style={{ flex: 1 }} />
        {message.time ? (
          <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
            {message.time}
          </T>
        ) : null}
      </View>
    </View>
  );
}

function QuickSteerBar({
  ownerId,
  targetMember,
  onClearTarget,
  onSent,
}: {
  ownerId: string;
  targetMember: string | null;
  onClearTarget: () => void;
  onSent: () => void;
}) {
  const { colors } = useTheme();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const label = targetMember && targetMember.toLowerCase() !== "coordinator" ? `@${targetMember}` : "@coordinator";
  const placeholder = targetMember && targetMember.toLowerCase() !== "coordinator"
    ? `Steer about @${targetMember}…`
    : "Steer swarm coordinator…";

  const submit = async () => {
    const prompt = formatSwarmSteerPrompt(targetMember, draft);
    if (!prompt || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendFollowUp(ownerId, prompt);
      setDraft("");
      onSent();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSending(false);
    }
  };

  return (
    <View
      style={{
        paddingHorizontal: space.md,
        paddingTop: space.sm,
        paddingBottom: space.sm,
        borderTopWidth: 1,
        borderTopColor: colors.line,
        backgroundColor: colors.surface,
        gap: space.xs,
      }}
    >
      {error ? <ErrorBanner error={error.message} onRetry={() => void submit()} /> : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Tap
          label={`Target ${label}. Reset to coordinator`}
          onPress={onClearTarget}
          style={{
            height: 30,
            paddingHorizontal: 10,
            borderRadius: radius.full,
            backgroundColor: targetMember && targetMember !== "coordinator" ? colors.accentSoft : colors.raised,
            justifyContent: "center",
          }}
        >
          <T
            variant="footnote"
            style={{
              fontWeight: "600",
              color: targetMember && targetMember !== "coordinator" ? colors.accent : colors.secondary,
            }}
          >
            {label}
          </T>
        </Tap>
        <View
          style={{
            flex: 1,
            minHeight: 36,
            justifyContent: "center",
            paddingHorizontal: space.md,
            borderRadius: radius.full,
            backgroundColor: colors.raised,
          }}
        >
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder={placeholder}
            placeholderTextColor={colors.muted}
            returnKeyType="send"
            onSubmitEditing={() => void submit()}
            style={{ color: colors.ink, fontSize: 15, paddingVertical: 6 }}
          />
        </View>
        <Tap
          label="Send steer message"
          disabled={!draft.trim() || sending}
          onPress={() => void submit()}
          style={{
            width: 36,
            height: 36,
            borderRadius: 18,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: draft.trim() && !sending ? colors.accent : colors.raised,
          }}
        >
          {sending ? (
            <ActivityIndicator size="small" color={colors.onAccent} />
          ) : (
            <Icon name="arrow.up" size={16} color={draft.trim() ? colors.onAccent : colors.muted} />
          )}
        </Tap>
      </View>
    </View>
  );
}

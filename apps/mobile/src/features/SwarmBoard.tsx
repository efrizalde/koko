import { router } from "expo-router";
import { useMemo, useState } from "react";
import { ScrollView, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import {
  filterSwarmMessages,
  sortSwarmMembers,
  swarmMemberCounts,
  swarmStatusSummary,
} from "../../../../packages/koko-client/src/swarm";
import type { SwarmMember, SwarmMessage, ThreadSwarmSnapshot } from "../state/protocol";
import { useSwarm } from "../state/useSwarm";
import { useListedThread, useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { InsetGroup, InsetGroupItem, ListRow, SectionHeader } from "../ui/List";
import { Markdown } from "../ui/Markdown";
import { Empty, ErrorBanner, Icon, IconButton, T, Tap } from "../ui/primitives";
import { Segmented } from "../ui/Segmented";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";

export type SwarmSegment = "overview" | "members" | "board";

const threadOf = (snapshot: ThreadState) => snapshot.thread;

export function openSwarm(threadId: string) {
  router.push({ pathname: "/swarm", params: { threadId } });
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
        backgroundColor: colors.raised,
      }}
    >
      <View>
        <Icon name="person.3" size={16} color={colors.secondary} />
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
              borderColor: colors.raised,
              backgroundColor: colors.positive,
            }}
          />
        )}
      </View>
      <T variant="label" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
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
  const [memberFilter, setMemberFilter] = useState("");
  const [query, setQuery] = useState("");

  const counts = useMemo(() => swarmMemberCounts(swarm), [swarm]);
  const summary = useMemo(() => swarmStatusSummary(swarm), [swarm]);

  const openThread = (targetId: string) => {
    beforeOpen?.();
    router.push({ pathname: "/thread/[id]", params: { id: targetId } });
  };

  return (
    <ScrollView
      style={[{ flex: 1 }, style]}
      contentContainerStyle={contentContainerStyle}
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
        <View style={{ gap: space.md }}>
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
            <OverviewSection ownerId={threadId} swarm={swarm} onOpenThread={openThread} />
          )}
          {segment === "members" && (
            <MembersSection
              ownerId={threadId}
              members={swarm.members ?? []}
              showKilled={showKilled}
              onToggleKilled={() => setShowKilled((prev) => !prev)}
              onOpenThread={openThread}
            />
          )}
          {segment === "board" && (
            <BoardSection
              swarm={swarm}
              channel={channel}
              memberFilter={memberFilter}
              query={query}
              onChannel={setChannel}
              onMember={setMemberFilter}
              onQuery={setQuery}
              tintColor={colors.raised}
            />
          )}
        </View>
      )}
    </ScrollView>
  );
}

function OverviewSection({
  ownerId,
  swarm,
  onOpenThread,
}: {
  ownerId: string;
  swarm: ThreadSwarmSnapshot;
  onOpenThread: (threadId: string) => void;
}) {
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
                    subtitle={[item.kind.toUpperCase(), item.member, item.detail].filter(Boolean).join(" · ")}
                    subtitleLines={2}
                    leading={
                      <Icon
                        name={severe ? "exclamationmark.circle" : "exclamationmark.triangle"}
                        size={18}
                        color={severe ? "#d9534f" : "#d98c00"}
                      />
                    }
                    chevron={!!target}
                    onPress={target ? () => onOpenThread(target) : undefined}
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
            {workstreams.map((stream, index) => (
              <InsetGroupItem key={stream.id} first={index === 0} last={index === workstreams.length - 1}>
                <ListRow
                  title={stream.title}
                  subtitle={[stream.state, stream.owners?.join(", "), stream.note].filter(Boolean).join(" · ")}
                  subtitleLines={2}
                />
              </InsetGroupItem>
            ))}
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
                  leading={<Icon name="checkmark.circle.fill" size={16} color="#2f9e44" />}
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
                  leading={<Icon name="exclamationmark.triangle" size={16} color="#d98c00" />}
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
  onToggleKilled,
  onOpenThread,
}: {
  ownerId: string;
  members: readonly SwarmMember[];
  showKilled: boolean;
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
          label={showKilled ? "Hide killed members" : "Show killed members"}
          onPress={onToggleKilled}
          style={{ alignSelf: "flex-end", paddingHorizontal: space.sm, paddingVertical: 6 }}
        >
          <T variant="footnote" tone="accent">
            {showKilled ? `Hide killed (${killedCount})` : `Show killed (${killedCount})`}
          </T>
        </Tap>
      )}
      {visible.length === 0 ? (
        <Empty
          icon="person.2"
          title="No active members"
          detail={killedCount > 0 ? "Show killed to inspect stopped workers." : "Workers appear here once added to the swarm."}
        />
      ) : (
        <InsetGroup>
          {visible.map((member, index) => {
            const target = member.thread_id && member.thread_id !== ownerId ? member.thread_id : null;
            const phase = member.failure
              ? "failed"
              : member.status === "working"
                ? "working"
                : member.status === "killed"
                  ? "stopped"
                  : "waiting";
            const meta = [
              member.role,
              member.model,
              member.workspace_mode,
              member.steps ? `${member.steps} steps` : null,
              member.posts ? `${member.posts} posts` : null,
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
                  leading={<StatusGlyph phase={phase} size={18} animated={member.status === "working"} />}
                  chevron={!!target}
                  onPress={target ? () => onOpenThread(target) : undefined}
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
            <MessageCard key={message.seq} message={message} />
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

function MessageCard({ message }: { message: SwarmMessage }) {
  const { colors } = useTheme();
  const isLong = message.text.length > 420 || message.text.split("\n").length > 10;
  const [expanded, setExpanded] = useState(!isLong);
  const shownText = isLong && !expanded ? `${message.text.slice(0, 320)}…` : message.text;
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
        <T variant="label" numberOfLines={1}>
          {message.agent}
        </T>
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
      {message.time ? (
        <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
          {message.time}
        </T>
      ) : null}
    </View>
  );
}

import { useDockInset } from "../src/ui/useDockInset";
import { router } from "expo-router";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ApprovalPanel } from "../src/features/Approvals";
import { count } from "../src/state/format";
import { useApp, warmPressedThread } from "../src/state/runtime";
import { ListRow, SectionHeader } from "../src/ui/List";
import { Empty } from "../src/ui/primitives";
import { StatusGlyph } from "../src/ui/TaskGlyphs";
import { CONTENT_MAX_WIDTH, gutter, space, useTheme } from "../src/ui/theme";
import { useLists } from "../src/state/useLists";
import { orderedMentionReminders } from "../../../packages/koko-client/src/mentionReminders";
import { dismissGroupMentionReminders, settleMention, useListState } from "../src/state/listState";
import { requestPinJump } from "../src/state/pins";

const openThread = (id: string) => router.push({ pathname: "/thread/[id]", params: { id } });

/** What needs a decision, then what is running. One empty state when there is neither. */
export default function Activity() {
  const dockInset = useDockInset();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const mentions = orderedMentionReminders(useListState().mentionReminders);
  const running = lists.threads.filter(
    (t) =>
      t.status === "running" ||
      t.status === "awaiting-approval" ||
      lists.activity.some(
        (a) =>
          a.thread_id === t.id &&
          a.active_agents + a.active_processes + a.active_monitors > 0,
      ),
  );
  const title = (threadId: string) =>
    lists.threads.find((t) => t.id === threadId)?.title || "Untitled thread";
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ flex: 1, backgroundColor: colors.page }}
      contentContainerStyle={{
        flexGrow: 1,
        paddingBottom: dockInset || insets.bottom + space["2xl"],
        width: "100%",
        maxWidth: CONTENT_MAX_WIDTH,
        alignSelf: "center",
      }}
    >
      {!app.approvals.length && !running.length && !mentions.length ? (
        <Empty
          icon="bell"
          title="Nothing needs you"
          detail="Mentions, approvals and running agents show up here."
        />
      ) : null}
      {mentions.length > 0 && (
        <>
          <SectionHeader title="Mentions of you" count={mentions.length} inset first />
          {mentions.map((reminder, index) => (
            <ListRow
              key={reminder.id}
              title={reminder.preview}
              subtitle={title(reminder.group_id)}
              subtitleLines={1}
              leading={<StatusGlyph phase="waiting" size={16} />}
              chevron
              separator={index < mentions.length - 1}
              label={`Mention in ${title(reminder.group_id)}: ${reminder.preview}`}
              menu={[
                { title: "Dismiss mentions in this group", icon: "envelope.open", onPress: () => dismissGroupMentionReminders(reminder.group_id) },
              ]}
              onPressIn={() => warmPressedThread(reminder.group_id)}
              onPress={() => {
                // Viewing the original settles exactly this reminder; the
                // composer draft for the thread is untouched.
                settleMention(reminder.id);
                requestPinJump(reminder.group_id, {
                  message_id: reminder.message_id,
                  turn_id: reminder.turn_id,
                  seq: reminder.seq,
                  role: reminder.role,
                  preview: reminder.preview,
                  pinned_at: reminder.at,
                });
                openThread(reminder.group_id);
              }}
            />
          ))}
        </>
      )}
      {app.approvals.length > 0 && (
        <>
          <SectionHeader title="Needs you" count={app.approvals.length} inset first={!mentions.length} />
          {app.approvals.map((approval) => (
            <View key={approval.id} style={{ marginBottom: space.lg }}>
              <ListRow
                title={title(approval.thread_id)}
                leading={<StatusGlyph phase="waiting" size={16} />}
                chevron
                onPress={() => openThread(approval.thread_id)}
                onPressIn={() => warmPressedThread(approval.thread_id)}
              />
              <View style={{ paddingHorizontal: gutter(width) }}>
                <ApprovalPanel approval={approval} />
              </View>
            </View>
          ))}
        </>
      )}
      {running.length > 0 && (
        <>
          <SectionHeader
            title="Working now"
            count={running.length}
            inset
            first={!app.approvals.length && !mentions.length}
          />
          {running.map((t, index) => {
            const a = lists.activity.find((x) => x.thread_id === t.id);
            const detail = [
              lists.projectLabelOf(t),
              a?.active_agents ? count(a.active_agents, "agent") : "",
              a?.active_processes ? count(a.active_processes, "process", "processes") : "",
              a?.active_monitors ? count(a.active_monitors, "monitor") : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <ListRow
                key={t.id}
                title={t.title || "Untitled thread"}
                subtitle={detail || undefined}
                subtitleLines={1}
                leading={
                  <StatusGlyph
                    phase={t.status === "awaiting-approval" ? "waiting" : "working"}
                    size={16}
                    animated
                  />
                }
                chevron
                separator={index < running.length - 1}
                onPress={() => openThread(t.id)}
                onPressIn={() => warmPressedThread(t.id)}
              />
            );
          })}
        </>
      )}
    </ScrollView>
  );
}

// One thread row for the phone Threads screen and the iPad sidebar: the kit's
// ListRow with the thread's anatomy (status or agent mark, title, project ·
// agent · state, time), the latest reply's preview under the subtitle, and
// its attention (a waiting request badge, an unread dot), plus nested
// delegated/subagent children and their disclosure.
import type { ThreadSearchHit } from "../state/protocol";
import { canMarkUnread, threadAttention } from "../../../../packages/koko-client/src/threadAttention";
import { visibleTurnRecap } from "../../../../packages/koko-client/src/turnRecap";
import { searchSegments, searchTextMatch } from "../../../../packages/koko-client/src/searchText";
import { childState, delegationRoleLabel } from "../../../../packages/koko-client/src/delegations";
import { router } from "expo-router";
import { memo, useMemo } from "react";
import { Text, View } from "react-native";
import { attentionSignals, dismissAttention, dismissGroupMentionReminders, markRead, markUnread, settleMention, useListState } from "../state/listState";
import { requestPinJump } from "../state/pins";
import { count } from "../state/format";
import { providerDisplayName, type Thread, type ThreadActivitySummary } from "../state/protocol";
import type { ThreadMachine } from "../state/machineLists";
import { errorText, isThreadCached, refresh, selectActivity, threadHasActivity, useAppValue, useThreadPreviewInputs, warmPressedThread } from "../state/runtime";
import { rowPreview } from "../state/rowPreview";
import { markThreadTap } from "../state/devTiming";
import type { StatusPhase } from "../state/status";
import { relativeTime, type ThreadRow } from "../state/threadList";
import { restoredSortTime } from "../state/restoredPlace";
import { ContextMenu } from "../ui/ActionMenu";
import { DisclosureRow, ListRow, rowInset, type SwipeAction } from "../ui/List";
import { haptics } from "../ui/haptics";
import type { MenuItem } from "../ui/menuModel";
import { Icon, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import { useSettings } from "../state/settings";
import { originLabel } from "../../../../packages/koko-client/src/forkMachine";
import { archiveThread, threadMenuItems, togglePinThread } from "./threadActions";
import { isSnoozed, wakeLabel } from "../../../../packages/koko-client/src/snooze";
import { THREAD_PROBLEM_LABEL, threadHasProblem } from "../../../../packages/koko-client/src/threadProblem";
import { threadMachineWord } from "../state/threadMachineModel";
import { nextTurnListLabel } from "../../../../packages/koko-client/src/harnessSwitch";
import { sameThreadRowShown, threadRowShown } from "../state/threadRowEquality";

const untitled = (thread: Thread) => thread.title.trim() || "Untitled thread";

/** "Needs input" / "Pending approval": the one coloured word in a row. */
function AttentionBadge({ text }: { text: string }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        paddingHorizontal: space.sm,
        paddingVertical: space["2xs"],
        borderRadius: radius.full,
        backgroundColor: colors.warningSoft,
      }}
    >
      <T variant="caption" tone="warning" numberOfLines={1} style={{ fontWeight: "600" }}>
        {text}
      </T>
    </View>
  );
}

/** Unseen personal mentions in this group (#443): a quiet `@` on the row itself, apart from the unread dot. */
function MentionHint({ count }: { count: number }) {
  const { colors } = useTheme();
  if (!count) return null;
  return (
    <T variant="caption" accessible={false} style={{ color: colors.accent, fontWeight: "700" }}>
      {count > 1 ? `@${count}` : "@"}
    </T>
  );
}

/**
 * The iPad sidebar's thread row, at the density of the original tablet sidebar (129bd40): the title in `label` with its
 * time in `caption`, and below it a 12 pt mark (agent, or the live status) with the subtitle in `caption`. No leading
 * column, no per-row fill: only the selected row draws its rounded pill. Long-press opens the same menu as the list.
 */
/** A thread's tags as quiet chips (#307): at most three, then "+N". Never interactive inside a row. */
function TagChips({ tags }: { tags?: readonly string[] | null }) {
  const { colors } = useTheme();
  if (!tags?.length) return null;
  const shown = tags.slice(0, 3);
  const labels = tags.length > shown.length ? [...shown, `+${tags.length - shown.length}`] : shown;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, paddingTop: 2 }}>
      {labels.map((label) => (
        <View
          key={label}
          style={{ paddingHorizontal: space.sm, paddingVertical: space["2xs"], borderRadius: radius.full, backgroundColor: colors.raised, maxWidth: 140 }}
        >
          <T variant="caption" tone="secondary" numberOfLines={1} style={{ fontWeight: "500" }}>
            {label}
          </T>
        </View>
      ))}
    </View>
  );
}

function CompactThreadRow({
  title,
  titleRanges,
  subtitle,
  preview,
  tags,
  mark,
  unread,
  mentions = 0,
  meta,
  badge,
  selected,
  dimmed,
  label,
  menu,
  onPress,
  onPressIn,
}: {
  title: string;
  titleRanges?: readonly { start: number; end: number }[];
  subtitle: string;
  /** The latest reply's preview, two quiet lines under the subtitle. */
  preview?: string | null;
  tags?: readonly string[] | null;
  mark: React.ReactNode;
  unread: boolean;
  mentions?: number;
  meta?: string;
  badge: string | null;
  selected: boolean;
  dimmed?: boolean;
  label: string;
  menu: readonly MenuItem[];
  onPress: () => void;
  onPressIn?: () => void;
}) {
  const { colors } = useTheme();
  const fill = selected ? colors.raised : "transparent";
  const body = (onLongPress?: Parameters<Parameters<typeof ContextMenu>[0]["children"]>[0]["onLongPress"]) => (
    <Tap
      label={label}
      selected={selected}
      feedback="highlight"
      onPress={onPress}
      onPressIn={onPressIn}
      onLongPress={onLongPress}
      style={{ paddingStart: 12, paddingEnd: 10, paddingVertical: 8, minHeight: 0, borderRadius: 11, gap: 3, backgroundColor: fill, ...(dimmed ? { opacity: 0.55 } : null) }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <T variant="label" numberOfLines={1} style={{ flex: 1 }}>
          {titleRanges?.length
            ? searchSegments(title, titleRanges).map((segment, index) =>
                segment.matched ? (
                  <Text key={index} style={{ color: colors.accent, fontWeight: "600" }}>
                    {segment.text}
                  </Text>
                ) : (
                  segment.text
                ),
              )
            : title}
        </T>
        <MentionHint count={mentions} />
        {unread ? <View accessible={false} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent }} /> : null}
        {badge ? (
          <AttentionBadge text={badge} />
        ) : meta ? (
          <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
            {meta}
          </T>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        <View style={{ width: 12, alignItems: "center" }}>{mark}</View>
        <T variant="caption" tone="secondary" numberOfLines={1} style={{ flex: 1 }}>
          {subtitle}
        </T>
      </View>
      {preview ? (
        <T variant="caption" tone="muted" numberOfLines={2} style={{ paddingStart: 19 }}>
          {preview}
        </T>
      ) : null}
      {tags?.length ? (
        <View style={{ paddingStart: 19 }}>
          <TagChips tags={tags} />
        </View>
      ) : null}
    </Tap>
  );
  if (!menu.length) return body();
  return (
    <ContextMenu items={menu} title={title} surface={fill} radius={11}>
      {({ onLongPress }) => body(onLongPress)}
    </ContextMenu>
  );
}

/** The sidebar's "3 helpers ›": a quiet caption that folds a thread's children. */
function CompactDisclosure({ title, open, onToggle }: { title: string; open: boolean; onToggle: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap
      label={`${title}, ${open ? "expanded" : "collapsed"}`}
      expanded={open}
      feedback="highlight"
      onPress={onToggle}
      style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingStart: 12, paddingEnd: 10, minHeight: 32, borderRadius: 9 }}
    >
      <T variant="caption" tone="secondary">
        {title}
      </T>
      <Icon name={open ? "chevron.down" : "chevron.right"} size={9} color={colors.muted} />
    </Tap>
  );
}

/** A project's "Settled" fold under its main threads: one tap opens or folds it. */
export function OlderDisclosure({ variant, open, onToggle }: { variant: ThreadRowContext["variant"]; open: boolean; onToggle: () => void }) {
  if (variant === "sidebar") return <CompactDisclosure title="Settled" open={open} onToggle={onToggle} />;
  return (
    <View style={{ minHeight: 44, justifyContent: "center" }}>
      <DisclosureRow title="Settled" open={open} onToggle={onToggle} />
    </View>
  );
}

/** The agent's mark, with an accent dot when a finished turn hasn't been seen. */
function AgentMark({ thread, unread }: { thread: Thread; unread: boolean }) {
  const { colors } = useTheme();
  return (
    <View>
      <ProviderMark kind={thread.provider.kind} size={20} />
      {unread ? (
        <View
          accessible={false}
          style={{
            position: "absolute",
            top: -3,
            end: -4,
            width: 10,
            height: 10,
            borderRadius: 5,
            borderWidth: 1.5,
            borderColor: colors.background,
            backgroundColor: colors.accent,
          }}
        />
      ) : null}
    </View>
  );
}

export type ThreadRowContext = {
  /** Phone list: project shown in the subtitle, swipe actions. Sidebar: grouped by project already. */
  variant: "list" | "sidebar";
  /** The active search query; title matches highlight while it is set. */
  query?: string;
  messageHits?: ReadonlyMap<string, ThreadSearchHit>;
  /** Shelf and flat rows sit outside a project group, so the subtitle names the project too. */
  showProject?: boolean;
  activeId?: string;
  /** The thread's logical project label (resolved by thread, never by its raw project id alone). */
  projectName: (thread: Pick<Thread, "id" | "project_id">) => string;
  /** "Compare 1 of 3" when the thread is one of several live comparison runs. */
  compareLabel?: (thread: Thread) => string | undefined;
  /** Where a thread lives, with more than one machine; its glyph and greyed state follow. */
  machine?: (threadId: string) => ThreadMachine | undefined;
  /** Live work of every machine's threads. Without it the computer's own activity is used. */
  activity?: readonly ThreadActivitySummary[];
  onToggleChildren: (threadId: string, open: boolean) => void;
  onError?: (message: string) => void;
};

function open(thread: Thread, variant: ThreadRowContext["variant"], hit?: ThreadSearchHit) {
  if (hit?.matched_seq != null) requestPinJump(thread.id, { seq: hit.matched_seq, matchedItemId: hit.matched_item_id ?? undefined });
  markThreadTap(thread.id, isThreadCached(thread.id));
  const target = { pathname: "/thread/[id]" as const, params: { id: thread.id } };
  if (variant === "sidebar") router.navigate(target);
  else router.push(target);
}

/** A row of `threadRows()`: a top-level thread or a nested child, then its disclosure. */
export const ThreadListRow = memo(ThreadListRowView, sameRow);

/**
 * `threadRows()` makes fresh row objects and the list a fresh context on every
 * recompute, so identity comparisons never hit and one thread's change
 * re-rendered every visible row. Compare what the row shows instead: the
 * context's answers for this thread, not the context object. Callbacks are
 * not compared; both callers pass stable setters, so a skipped row's handlers
 * stay correct. Activity the row subscribes to itself re-renders it directly.
 */
function sameRow(a: { row: ThreadRow; ctx: ThreadRowContext }, b: { row: ThreadRow; ctx: ThreadRowContext }) {
  if (a.ctx.messageHits?.get(a.row.thread.id) !== b.ctx.messageHits?.get(b.row.thread.id)) return false;
  const shown = ({ row, ctx }: { row: ThreadRow; ctx: ThreadRowContext }) =>
    threadRowShown({
      row,
      variant: ctx.variant,
      query: ctx.query,
      showProject: ctx.showProject,
      selected: ctx.activeId === row.thread.id,
      projectName: ctx.projectName(row.thread),
      compareLabel: ctx.compareLabel?.(row.thread),
      machine: ctx.machine?.(row.thread.id),
      working: ctx.activity ? threadHasActivity(row.thread, ctx.activity) : undefined,
    });
  return sameThreadRowShown(shown(a), shown(b));
}

function ThreadListRowView({
  row,
  ctx,
}: {
  row: ThreadRow;
  ctx: ThreadRowContext;
}) {
  // Only the activity list: a whole-app subscription redrew every visible row on any publish.
  const appActivity = useAppValue(selectActivity);
  const list = useListState();
  // A computer that groups inactive threads (0.25) reports `older_after`.
  const older = useSettings().settings?.older_after !== undefined;
  const { thread, depth, childCount, open: childrenOpen, child } = row;
  const indent = Math.min(depth, 2) * space.lg;
  const home = ctx.machine?.(thread.id);
  const agent = providerDisplayName(thread.provider.kind) ?? thread.provider.kind;
  const fail = (e: unknown) => ctx.onError?.(errorText(e, "change the thread"));
  // The latest reply's preview: the daemon's when the list carries it, else the transcript already on the device.
  const hit = ctx.messageHits?.get(thread.id);
  const excerpt = hit?.snippet?.replace(/\s+/g, " ");
  const previewInputs = useThreadPreviewInputs(thread.id);
  const preview = useMemo(
    () => rowPreview({ daemonPreview: thread.latest_reply_preview, fallbackReply: previewInputs.reply, prNumbers: previewInputs.prNumbers }),
    [thread.latest_reply_preview, previewInputs],
  );

  let leading;
  // The sidebar's 12 pt mark: the same status or agent, smaller.
  let mark: React.ReactNode;
  let unread = false;
  let mentionCount = 0;
  let subtitle: string;
  let badge: string | null = null;
  let label: string;
  const menu: MenuItem[] = [];
  let swipe: { leading?: SwipeAction[]; trailing?: SwipeAction[] } | undefined;

  if (child) {
    const pending = list.pending[thread.id]?.own ?? null;
    const state = childState(thread, pending);
    leading = (
      <StatusGlyph phase={state.phase as StatusPhase} animated={state.phase === "working" || state.phase === "waiting"} />
    );
    mark = <StatusGlyph phase={state.phase as StatusPhase} size={12} animated={state.phase === "working" || state.phase === "waiting"} />;
    const kind = thread.delegation ? delegationRoleLabel(thread.delegation.role) : "Subagent";
    // A cached row from an offline machine is dimmed and says Offline; its last status word is
    // stale until the machine catches up, so it stays hidden rather than claiming Done/Working.
    subtitle = home?.offline ? `${kind} · Offline` : preview.prFact ? `${kind} · ${state.word} · ${preview.prFact}` : `${kind} · ${state.word}`;
    label = [untitled(thread), home?.offline ? `${kind} · Offline` : `${kind} · ${state.word}`, preview.prSpoken, preview.spoken].filter(Boolean).join(", ");
  } else {
    const attention = threadAttention(thread, attentionSignals(list));
    const threadMentions = list.mentionReminders.filter((r) => r.group_id === thread.id);
    mentionCount = threadMentions.length;
    const newestMention = [...threadMentions].sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq)[0];
    const stale = !!home?.offline;
    badge = stale ? null : attention.badge;
    unread = !stale && attention.unread;
    const running = !stale && threadHasActivity(thread, ctx.activity ?? appActivity);
    const waiting = !stale && (attention.kind === "blocked" || thread.status === "awaiting-approval");
    const damaged = !stale && threadHasProblem(thread);
    const failed = !stale && (attention.kind === "failed" || damaged);
    const word = waiting ? null : stale ? null : isSnoozed(thread) ? `Snoozed ${wakeLabel(thread)}` : running ? "Working" : damaged ? THREAD_PROBLEM_LABEL : failed ? "Failed" : null;
    // The latest turn's recap (#178) while the thread needs attention for it; it says "Failed" itself.
    // The pending badge and the snooze wake time already name the state, so they win over the recap.
    const recapLine = stale || running || damaged ? null : visibleTurnRecap(thread.recap ?? undefined, unread || waiting || failed, !!badge || isSnoozed(thread));
    leading = waiting ? (
      <StatusGlyph phase="waiting" animated />
    ) : running ? (
      <StatusGlyph phase="working" animated />
    ) : failed ? (
      <StatusGlyph phase="failed" />
    ) : (
      <AgentMark thread={thread} unread={unread} />
    );
    mark = waiting ? (
      <StatusGlyph phase="waiting" size={12} animated />
    ) : running ? (
      <StatusGlyph phase="working" size={12} animated />
    ) : failed ? (
      <StatusGlyph phase="failed" size={12} />
    ) : (
      <ProviderMark kind={thread.provider.kind} size={12} />
    );
    const withProject = ctx.variant === "list" || ctx.showProject;
    const parts = withProject ? [ctx.projectName(thread), agent] : [agent];
    const compare = ctx.compareLabel?.(thread);
    if (compare) parts.push(compare);
    // A pending next-turn pick (#496) beside the agent it will replace.
    const nextTurn = nextTurnListLabel(thread);
    if (nextTurn) parts.push(nextTurn);
    // A thread another machine started by a fork or a delegation says where it came from.
    const from = originLabel(thread);
    if (from) parts.push(from);
    if (preview.prFact) parts.push(preview.prFact);
    if (home?.offline) parts.push("Offline");
    if (recapLine && (word === null || word === "Failed")) parts.push(recapLine);
    else if (word) parts.push(word);
    // Where the thread lives, in the same quiet line after the agent ("Claude Code · SatyaMas"), only for a machine
    // other than the one the phone is paired with. VoiceOver hears it as "On SatyaMas".
    const where = threadMachineWord(home);
    const shown = where ? [...parts.slice(0, withProject ? 2 : 1), where, ...parts.slice(withProject ? 2 : 1)] : parts;
    subtitle = shown.join(" · ");
    // The spoken label says the pull-request fact in words and carries the preview's shortened spoken form.
    const spokenParts = parts.map((part) => (part === preview.prFact ? preview.prSpoken! : part));
    label = [untitled(thread), spokenParts.join(" · "), where ? `On ${home!.name}` : "", excerpt ?? preview.spoken, badge, mentionCount ? `${mentionCount} mention${mentionCount === 1 ? "" : "s"} of you` : "", unread && !recapLine ? "Finished, to review" : "", thread.pinned ? "Pinned" : "", thread.tags?.length ? `Tagged ${thread.tags.join(", ")}` : ""]
      .filter(Boolean)
      .join(", ");

    menu.push(...threadMenuItems(thread, { refresh: () => refresh(home?.machineId), onError: ctx.onError, older }));
    // Mark unread is hidden while the thread waits or errored: it already asks for the reader.
    if (attention.unread)
      menu.splice(1, 0, { title: "Mark as read", icon: "envelope.open", onPress: () => markRead(thread.id) });
    else if (canMarkUnread(thread, attentionSignals()))
      menu.splice(1, 0, { title: "Mark as unread", icon: "envelope.badge", onPress: () => markUnread(thread.id) });
    if (attention.kind === "blocked" || attention.kind === "failed")
      menu.splice(2, 0, { title: "Dismiss", icon: "xmark.circle", onPress: () => dismissAttention([thread]) });
    if (newestMention) {
      menu.splice(
        0,
        0,
        {
          title: "Jump to mention",
          icon: "bell",
          onPress: () => {
            // Viewing the original settles exactly this reminder; the draft is untouched.
            settleMention(newestMention.id);
            requestPinJump(thread.id, {
              message_id: newestMention.message_id,
              turn_id: newestMention.turn_id,
              seq: newestMention.seq,
              role: newestMention.role,
              preview: newestMention.preview,
              pinned_at: newestMention.at,
            });
            open(thread, ctx.variant);
          },
        },
        { title: "Dismiss mentions", icon: "checkmark.circle", onPress: () => dismissGroupMentionReminders(thread.id) },
      );
    }

    if (ctx.variant === "list" && thread.status !== "archived")
      swipe = {
        leading: [
          {
            title: thread.pinned ? "Unpin" : "Pin",
            icon: "pin",
            tone: "accent",
            full: true,
            onPress: (via) => {
              // A tapped pin confirms by feel once it lands; a full swipe
              // already fired its threshold and commit haptics, and a
              // failure keeps the error with no success haptic.
              void togglePinThread(thread)
                .then(() => {
                  if (via === "tap") haptics.success();
                })
                .catch(fail);
            },
          },
        ],
        trailing: [
          {
            title: "Archive",
            icon: "archivebox",
            tone: "neutral",
            full: true,
            onPress: () => {
              void archiveThread(thread.id, restoredSortTime(thread), thread.last_seq).catch(fail);
            },
          },
        ],
      };
  }

  if (ctx.variant === "sidebar")
    return (
      <View style={{ paddingStart: indent }}>
        <CompactThreadRow
          title={untitled(thread)}
          titleRanges={ctx.query ? searchTextMatch(untitled(thread), ctx.query)?.ranges : undefined}
          subtitle={subtitle}
          preview={excerpt ?? preview.text}
          tags={child ? undefined : thread.tags}
          mark={mark}
          unread={unread}
          mentions={mentionCount}
          meta={child ? undefined : relativeTime(restoredSortTime(thread))}
          badge={badge}
          selected={ctx.activeId === thread.id}
          dimmed={home?.offline}
          label={label}
          menu={menu}
          onPress={() => open(thread, ctx.variant, hit)}
          onPressIn={() => warmPressedThread(thread.id)}
        />
        {childCount > 0 ? (
          <CompactDisclosure title={count(childCount, "helper")} open={childrenOpen} onToggle={() => ctx.onToggleChildren(thread.id, !childrenOpen)} />
        ) : null}
      </View>
    );

  return (
    <View style={{ paddingStart: indent }}>
      <ListRow
        title={untitled(thread)}
        titleRanges={ctx.query ? searchTextMatch(untitled(thread), ctx.query)?.ranges : undefined}
        subtitle={subtitle}
        subtitleLines={1}
        preview={excerpt ?? preview.text ?? undefined}
        chips={child ? undefined : <TagChips tags={thread.tags} />}
        leading={leading}
        meta={child ? undefined : relativeTime(restoredSortTime(thread))}
        trailing={
          badge || mentionCount ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <MentionHint count={mentionCount} />
              {badge ? <AttentionBadge text={badge} /> : null}
            </View>
          ) : undefined
        }
        dimmed={home?.offline}
        selected={ctx.activeId === thread.id}
        label={label}
        onPress={() => open(thread, ctx.variant, hit)}
        onPressIn={() => warmPressedThread(thread.id)}
        menu={menu.length ? menu : undefined}
        menuTitle={untitled(thread)}
        swipe={swipe}
      />
      {childCount > 0 ? (
        <View style={{ minHeight: 36, justifyContent: "center" }}>
          <DisclosureRow
            title={count(childCount, "helper")}
            open={childrenOpen}
            indent={rowInset(true) - space.lg}
            onToggle={() => ctx.onToggleChildren(thread.id, !childrenOpen)}
          />
        </View>
      ) : null}
    </View>
  );
}

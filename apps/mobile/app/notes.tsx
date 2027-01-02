import { useDockInset } from "../src/ui/useDockInset";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, View, useWindowDimensions } from "react-native";
import Animated, {
  useAnimatedScrollHandler,
  useSharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { attempt, noteMenuItems } from "../src/features/noteActions";
import { ScopeBar } from "../src/features/ScopeBar";
import { confirm } from "../src/ui/Alert";
import { ContextMenu, HeaderActions } from "../src/ui/ActionMenu";
import {
  deleteNote,
  deleteNotes,
  dismissUndo,
  loadNotes,
  pinNote,
  purgeNote,
  restoreNote,
  restoreNotes,
  searchNotes,
  useNotes,
} from "../src/state/notes";
import {
  checklistBadge,
  daysLeft,
  filterNotes,
  groupNotes,
  noteAuthor,
  notePreviewText,
  noteProjectChips,
  noteTitle,
  pinnedGalleryColumns,
  pinnedGalleryRows,
  scopeNotes,
  type SearchHit,
} from "../src/state/notesModel";
import { useProjectScope } from "../src/state/projectScope";
import { scopeLabel } from "../src/state/scopeModel";
import { count } from "../src/state/format";
import { isFreeChatProject, type NoteSummary } from "../src/state/protocol";
import { activeEnvironment, useApp, useNetworkLive } from "../src/state/runtime";
import { useInSpace } from "../src/state/spaces";
import { relativeTime } from "../src/state/threadList";
import {
  DisclosureRow,
  ListRow,
  SectionFooter,
  SectionHeader,
  Swipeable,
  type SwipeAction,
} from "../src/ui/List";
import { Button, Empty, ErrorBanner, Icon, T, Tap } from "../src/ui/primitives";
import { PullRefresh } from "../src/ui/PullRefresh";
import { ListSearch } from "../src/ui/Search";
import { ProjectDot } from "../src/ui/TaskGlyphs";
import { CONTENT_MAX_WIDTH, radius, space, useTextScale, useTheme } from "../src/ui/theme";
import { Toast } from "../src/ui/Toast";
import { useLists } from "../src/state/useLists";

/** One pinned card: its note, where it lives, and a search snippet if any. */
type PinnedItem = { note: NoteSummary; context: string; author: string; snippet?: string };

type Row =
  | {
      key: string;
      kind: "header";
      title: string;
      count?: number;
      first: boolean;
      action?: { title: string; label: string; onPress: () => void };
      open?: boolean;
      onToggle?: () => void;
    }
  | {
      key: string;
      kind: "note";
      note: NoteSummary;
      author: string;
      /** Draw the inset hairline under it (not after a section's last row). */
      separator: boolean;
      context?: string;
      snippet?: string;
      /** A thread note inside its project's disclosure. */
      nested?: boolean;
    }
  | { key: string; kind: "gallery"; items: PinnedItem[]; last: boolean }
  | { key: string; kind: "disclosure"; title: string; count: number; open: boolean; onToggle: () => void }
  | { key: string; kind: "empty"; ids: string[] }
  | { key: string; kind: "scopeEmpty"; text: string; project?: string }
  | { key: string; kind: "footnote"; text: string };

/** Swipes: Pin on the leading edge, Delete (full swipe) on the trailing one; Restore and Delete forever once deleted. */
function swipeFor(note: NoteSummary): { leading: SwipeAction[]; trailing: SwipeAction[] } {
  const title = noteTitle(note);
  if (note.deleted_at)
    return {
      leading: [
        {
          title: "Restore",
          icon: "arrow.uturn.left.circle",
          tone: "accent",
          full: true,
          onPress: () => attempt(() => restoreNote(note.id)),
        },
      ],
      trailing: [
        {
          title: "Delete",
          icon: "trash",
          tone: "negative",
          onPress: () =>
            confirm({
              title: `Delete “${title}” forever?`,
              message: "This can’t be undone.",
              confirm: "Delete forever",
              destructive: true,
              onConfirm: () => attempt(() => purgeNote(note.id)),
            }),
        },
      ],
    };
  return {
    leading: [
      {
        title: note.pinned ? "Unpin" : "Pin",
        icon: note.pinned ? "pin.slash" : "pin",
        tone: "accent",
        full: true,
        onPress: () => attempt(() => pinNote(note.id, !note.pinned)),
      },
    ],
    trailing: [
      {
        title: "Delete",
        icon: "trash",
        tone: "negative",
        full: true,
        onPress: () => attempt(() => deleteNote(note.id)),
      },
    ],
  };
}

const NoteRow = memo(function NoteRow({
  note,
  author,
  separator,
  context,
  snippet,
  nested,
}: Omit<Extract<Row, { kind: "note" }>, "key" | "kind">) {
  const badge = checklistBadge(note);
  const deleted = !!note.deleted_at;
  const left = deleted ? daysLeft(note.deleted_at!) : null;
  const preview = (snippet ?? note.preview).replace(/\s+/g, " ").trim();
  const title = noteTitle(note);
  // An untitled note borrows its first line as the title: don't repeat it underneath.
  const body = note.title.trim() ? preview : "";
  const where = deleted ? note.origin || context : context;
  const subtitle = [author, where, badge ? `${badge} done` : "", body].filter(Boolean).join(" · ");
  return (
    <ListRow
      title={title}
      subtitle={subtitle || undefined}
      subtitleLines={1}
      leading={nested ? "text.bubble" : undefined}
      meta={deleted ? (left === null ? undefined : `${left}d left`) : relativeTime(note.updated_at)}
      label={[
        title,
        subtitle,
        deleted ? (left === null ? "deleted" : `deleted, ${count(left, "day")} left`) : note.pinned ? "pinned" : "",
      ]
        .filter(Boolean)
        .join(", ")}
      onPress={() => router.push({ pathname: "/note", params: { id: note.id } })}
      menu={noteMenuItems(note)}
      menuTitle={title}
      swipe={swipeFor(note)}
      separator={separator}
    />
  );
});

/**
 * A pinned note as a tinted gallery card: title, preview, checklist count,
 * and a footer naming its project and age. Tap, long-press menu, and swipe
 * actions match the rows below exactly. `height` is the row's tallest card,
 * so footers align; until the row measures, the card sizes to its content
 * and reports that height through `onMeasure`.
 */
const PinnedCard = memo(function PinnedCard({
  item,
  height,
  onMeasure,
}: {
  item: PinnedItem;
  height?: number;
  onMeasure: (id: string, height: number) => void;
}) {
  const { colors } = useTheme();
  const { note, context, author, snippet } = item;
  const badge = checklistBadge(note);
  const title = noteTitle(note);
  const preview = notePreviewText(note, snippet);
  const age = relativeTime(note.updated_at);
  const swipe = swipeFor(note);
  return (
    <View
      onLayout={(e) => {
        if (height == null) onMeasure(note.id, e.nativeEvent.layout.height);
      }}
      style={{
        flex: 1,
        borderRadius: radius.md,
        overflow: "hidden",
        backgroundColor: colors.accentSoft,
      }}
    >
      <Swipeable leading={swipe.leading} trailing={swipe.trailing} background={colors.accentSoft}>
        <ContextMenu items={noteMenuItems(note)} title={title} surface={colors.accentSoft} radius={radius.md}>
          {({ onLongPress }) => (
            <Tap
              label={[title, preview, badge ? `${badge} done` : "", author, context, age, "pinned"]
                .filter(Boolean)
                .join(", ")}
              onPress={() => router.push({ pathname: "/note", params: { id: note.id } })}
              onLongPress={onLongPress}
              style={{
                height,
                backgroundColor: colors.accentSoft,
                borderRadius: radius.md,
                padding: space.md,
                justifyContent: "flex-start",
              }}
            >
              <T variant="headline" numberOfLines={3}>
                {title}
              </T>
              {preview ? (
                <T variant="subhead" tone="secondary" numberOfLines={4} style={{ marginTop: space.xs }}>
                  {preview}
                </T>
              ) : null}
              <View style={{ marginTop: "auto", paddingTop: space.md, gap: space.xs }}>
                {badge ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Icon name="checklist" size={14} color={colors.secondary} />
                    <T variant="footnote" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
                      {`${badge} done`}
                    </T>
                  </View>
                ) : null}
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <ProjectDot projectId={note.scope === "global" ? null : note.project_id} />
                  <T variant="footnote" tone="muted" numberOfLines={1} style={{ flex: 1 }}>
                    {`${author} · ${context}`}
                  </T>
                  <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
                    {age}
                  </T>
                </View>
              </View>
            </Tap>
          )}
        </ContextMenu>
      </Swipeable>
    </View>
  );
});

/** One gallery row: cards share the tallest card's height so footers align. */
function GalleryRow({ items, columns, last }: { items: PinnedItem[]; columns: 1 | 2; last: boolean }) {
  const [heights, setHeights] = useState<Record<string, number>>({});
  const measured = items.every((item) => heights[item.note.id] != null);
  const height = measured ? Math.max(...items.map((item) => heights[item.note.id]!)) : undefined;
  const onMeasure = useCallback((id: string, next: number) => {
    setHeights((prev) => (prev[id] === next ? prev : { ...prev, [id]: next }));
  }, []);
  return (
    <View
      style={{
        flexDirection: "row",
        gap: space.md,
        paddingHorizontal: space.lg,
        marginBottom: last ? 0 : space.md,
      }}
    >
      {items.map((item) => (
        <PinnedCard key={item.note.id} item={item} height={height} onMeasure={onMeasure} />
      ))}
      {columns === 2 && items.length === 1 ? <View style={{ flex: 1 }} /> : null}
    </View>
  );
}

function EmptyNotes({ ids }: { ids: string[] }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
        minHeight: 44,
        paddingHorizontal: space.lg,
        marginTop: space.lg,
      }}
    >
      <T variant="subhead" tone="secondary" style={{ flex: 1 }}>
        {count(ids.length, "empty note")}
      </T>
      <Button
        role="plain"
        size="medium"
        label={`Delete ${count(ids.length, "empty note")}`}
        onPress={() => attempt(() => deleteNotes(ids))}
      >
        Delete
      </Button>
    </View>
  );
}

function UndoBar({ bottom }: { bottom: number }) {
  const { undo } = useNotes();
  if (!undo) return null;
  return (
    <Toast
      key={undo.ids.join(",")}
      text={undo.ids.length > 1 ? `${count(undo.ids.length, "note")} deleted` : "Note deleted"}
      bottom={bottom}
      onDismiss={dismissUndo}
      action={{
        title: "Undo",
        icon: "arrow.uturn.backward",
        onPress: () => attempt(() => restoreNotes(undo.ids)),
      }}
    />
  );
}

export default function Notes() {
  const dockInset = useDockInset();
  const { projectId } = useLocalSearchParams<{ projectId?: string }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { notes, loaded, unsupported, error, undo } = useNotes();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  // Notes read and write through the network: another member answers while this computer is away.
  const connected = useNetworkLive();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const computer = activeEnvironment()?.name ?? "your computer";
  const searching = query.trim().length > 0;
  // Global notes show in every space; project notes in their project's space.
  const inSpace = useInSpace();
  // A link from a project page opens on that project; the filter can widen it.
  const [scope, setScope] = useProjectScope("notes", projectId);
  const scopeProject = scope === "all" || scope === "global" ? undefined : scope;
  const { width, fontScale } = useWindowDimensions();
  const { textScale } = useTextScale();
  const contentWidth = Math.min(width, CONTENT_MAX_WIDTH);
  const columns = pinnedGalleryColumns(contentWidth, fontScale * textScale);
  // All, Global, then projects with live notes here; the active chip stays.
  const chips = useMemo(
    () => noteProjectChips(notes, lists.projects, scope, inSpace, isFreeChatProject),
    [notes, lists.projects, scope, inSpace],
  );
  const offset = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      offset.set(event.contentOffset.y + (event.contentInset?.top ?? 0));
    },
  });

  // The daemon also searches note bodies; titles and previews match instantly.
  const lastQuery = useRef("");
  useEffect(() => {
    const text = query.trim();
    lastQuery.current = text;
    if (text.length < 2 || !connected) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      void searchNotes(text)
        .then((results) => {
          if (lastQuery.current === text) setHits(results);
        })
        .catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [query, connected]);

  const reload = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadNotes();
    } finally {
      setRefreshing(false);
    }
  }, []);

  const newNote = useCallback(
    (project?: string) =>
      router.push({
        pathname: "/note",
        params: { new: "1", ...(project ? { projectId: project } : {}) },
      }),
    [],
  );

  const hasNotes =
    notes.some((n) => inSpace(n.project_id)) ||
    (!!scopeProject && notes.some((n) => n.project_id === scopeProject));
  const rows = useMemo<Row[]>(() => {
    if (!hasNotes) return [];
    const scopedNotes = scopeNotes(notes, scope, inSpace);
    const { notes: visible, snippets } = filterNotes(scopedNotes, query, hits);
    const groups = groupNotes(visible, lists.projects, isFreeChatProject);
    const out: Row[] = [];
    const header = (row: Omit<Extract<Row, { kind: "header" }>, "kind" | "first">) =>
      out.push({ ...row, kind: "header", first: out.length === 0 });
    const authorOf = (n: NoteSummary) => noteAuthor(n, app.threads);
    const list = (
      prefix: string,
      items: NoteSummary[],
      options: { context?: (n: NoteSummary) => string | undefined; nested?: boolean } = {},
    ) =>
      items.forEach((note, i) =>
        out.push({
          key: `${prefix}:${note.id}`,
          kind: "note",
          note,
          author: authorOf(note),
          separator: i < items.length - 1,
          context: options.context?.(note),
          snippet: snippets.get(note.id),
          nested: options.nested,
        }),
      );
    const placeOf = (n: NoteSummary) =>
      n.scope === "global"
        ? "Global"
        : (lists.projects.find((p) => p.id === n.project_id)?.name ??
          (n.project_id && isFreeChatProject(n.project_id) ? "Chats" : "Project"));
    const add = (title: string, project?: string) =>
      connected
        ? { title: "New", label: `New note in ${title}`, onPress: () => newNote(project) }
        : undefined;
    if (groups.pinned.length) {
      header({ key: "h:pinned", title: "Pinned", count: groups.pinned.length });
      const cards = groups.pinned.map<PinnedItem>((note) => ({
        note,
        author: authorOf(note),
        context: placeOf(note),
        snippet: snippets.get(note.id),
      }));
      const gallery = pinnedGalleryRows(cards, columns);
      gallery.forEach((items, i) =>
        out.push({
          key: `gallery:${items.map((item) => item.note.id).join(",")}`,
          kind: "gallery",
          items,
          last: i === gallery.length - 1,
        }),
      );
    }
    // Always offer Global so there is somewhere obvious to add a note.
    if (!scopeProject && (groups.global.length || !searching)) {
      header({
        key: "h:global",
        title: "Global",
        count: groups.global.length || undefined,
        action: add("Global"),
      });
      list("global", groups.global);
      if (!groups.global.length && !searching)
        out.push({ key: "e:global", kind: "footnote", text: "No global notes yet." });
    }
    for (const group of groups.projects) {
      header({
        key: `h:${group.projectId}`,
        title: group.name,
        count: group.notes.length || undefined,
        action: add(group.name, group.projectId),
      });
      list(`p:${group.projectId}`, group.notes);
      if (group.threadNotes.length) {
        const expanded = searching || !!open[`t:${group.projectId}`];
        out.push({
          key: `d:${group.projectId}`,
          kind: "disclosure",
          title: "Thread notes",
          count: group.threadNotes.length,
          open: expanded,
          onToggle: () => setOpen((v) => ({ ...v, [`t:${group.projectId}`]: !expanded })),
        });
        if (expanded) list(`t:${group.projectId}`, group.threadNotes, { nested: true });
      }
    }
    // A project with nothing filed under it yet still offers a way to start.
    if (scopeProject && !searching && !visible.some((n) => !n.deleted_at))
      out.push({
        key: "e:scope",
        kind: "scopeEmpty",
        text: `No notes in ${scopeLabel(scope, lists.projects)} yet.`,
        project: scopeProject,
      });
    if (groups.empty.length && !searching)
      out.push({ key: "empty", kind: "empty", ids: groups.empty.map((n) => n.id) });
    if (groups.chats.length) {
      const expanded = searching || !!open.chats;
      header({
        key: "h:chats",
        title: "Chats",
        count: groups.chats.length,
        open: expanded,
        onToggle: () => setOpen((v) => ({ ...v, chats: !expanded })),
      });
      if (expanded) list("chat", groups.chats);
    }
    if (groups.deleted.length) {
      const expanded = searching || !!open.deleted;
      header({
        key: "h:deleted",
        title: "Recently deleted",
        count: groups.deleted.length,
        open: expanded,
        onToggle: () => setOpen((v) => ({ ...v, deleted: !expanded })),
      });
      if (expanded) {
        list("del", groups.deleted);
        out.push({
          key: "f:deleted",
          kind: "footnote",
          text: "Deleted notes are removed for good after 30 days.",
        });
      }
    }
    return out;
  }, [notes, hits, query, open, lists.projects, app.threads, scope, scopeProject, hasNotes, connected, searching, newNote, inSpace, columns]);

  const nothing = loaded && !unsupported && !hasNotes;
  const noMatch = searching && !rows.some((r) => r.kind === "note" || r.kind === "gallery");
  // Android draws edge to edge: keep the last row clear of the gesture bar and fade what scrolls under it.
  const edge = dockInset ? 0 : 24;
  // iOS 26 puts the header search bar at the bottom: the toast sits above it.
  const toastLift = dockInset ? dockInset - insets.bottom : (Platform.OS === "ios" ? 56 : 0);

  const scopeBar =
    loaded && !unsupported ? <ScopeBar scope={scope} onChange={setScope} chips={chips} /> : null;

  return (
    <View style={{ flex: 1, backgroundColor: colors.page }}>
      <Stack.Screen
        options={{
          title: "Notes",
          headerLargeTitleEnabled: true,
        }}
      />
      <HeaderActions
        buttons={[
          {
            icon: "square.and.pencil",
            label: "New note",
            disabled: !connected || unsupported,
            onPress: () => newNote(scopeProject),
          },
        ]}
      />
      {Platform.OS === "ios" ? (
        <ListSearch value={query} onChangeText={setQuery} placeholder="Search notes" />
      ) : (
        <View>
          {hasNotes && (
            <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.xs }}>
              <ListSearch value={query} onChangeText={setQuery} placeholder="Search notes" />
            </View>
          )}
          {scopeBar}
        </View>
      )}
      <PullRefresh offset={offset} refreshing={refreshing} onRefresh={reload} label="Refreshing notes">
        <Animated.FlatList
          data={rows}
          onScroll={onScroll}
          scrollEventThrottle={16}
          keyExtractor={(row) => row.key}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            paddingBottom: (dockInset || insets.bottom + space.xl + edge) + (undo ? 72 : 0),
            maxWidth: CONTENT_MAX_WIDTH,
            width: "100%",
            alignSelf: "center",
          }}
          // iOS keeps search in the navigation bar, so the bar leads the list.
          ListHeaderComponent={Platform.OS === "ios" ? scopeBar : undefined}
          renderItem={({ item }) => {
            switch (item.kind) {
              case "header":
                return (
                  <SectionHeader
                    title={item.title}
                    count={item.count}
                    action={item.action}
                    open={item.open}
                    onToggle={item.onToggle}
                    first={item.first}
                    inset
                  />
                );
              case "note":
                return (
                  <NoteRow
                    note={item.note}
                    author={item.author}
                    separator={item.separator}
                    context={item.context}
                    snippet={item.snippet}
                    nested={item.nested}
                  />
                );
              case "gallery":
                return (
                  <GalleryRow
                    // Remeasure when the width, text size, or a card's text changes.
                    key={`${contentWidth}:${fontScale}:${textScale}:${item.items
                      .map((card) => `${card.note.id}@${card.note.updated_at}:${card.snippet ?? ""}`)
                      .join("|")}`}
                    items={item.items}
                    columns={columns}
                    last={item.last}
                  />
                );
              case "disclosure":
                return (
                  <DisclosureRow
                    title={item.title}
                    count={item.count}
                    open={item.open}
                    onToggle={item.onToggle}
                  />
                );
              case "empty":
                return <EmptyNotes ids={item.ids} />;
              case "footnote":
                return <Empty variant="inline" title={item.text} />;
              case "scopeEmpty":
                return (
                  <Empty
                    variant="inline"
                    title={item.text}
                    action={
                      connected ? (
                        <Button role="plain" size="medium" onPress={() => newNote(item.project)}>
                          New note
                        </Button>
                      ) : undefined
                    }
                  />
                );
            }
          }}
          ListEmptyComponent={
            !connected && !loaded ? (
              <Empty
                icon="doc.text"
                title="Connect your computer"
                detail="Notes live on your computer and sync with this phone."
                action={
                  <Button onPress={() => router.push(app.activeId ? "/machines" : "/connect")}>
                    {app.activeId ? "Open connections" : "Connect your computer"}
                  </Button>
                }
              />
            ) : unsupported ? (
              <Empty
                icon="doc.text"
                title="Update Koko on your computer"
                detail="This computer’s Koko is too old to keep notes. Update it, then open Notes again."
              />
            ) : !loaded ? (
              <Empty variant="inline" title="Loading notes…" />
            ) : undefined
          }
          ListFooterComponent={
            <View>
              <ErrorBanner error={error} onRetry={() => void loadNotes()} />
              {nothing && (
                <Empty
                  icon="doc.text"
                  title="Your notes, across every project"
                  detail="Jot down ideas, checklists and reminders. Start a line with - [ ] to make a checklist."
                  action={
                    <Button icon="note.text.badge.plus" onPress={() => newNote(scopeProject)}>
                      New note
                    </Button>
                  }
                />
              )}
              {noMatch && !nothing && loaded && (
                <Empty variant="inline" title={`No notes match “${query.trim()}”.`} />
              )}
              {hasNotes && !searching && (
                <View style={{ marginTop: space.xl }}>
                  <SectionFooter inset>{`Notes live on ${computer} and sync with this phone.`}</SectionFooter>
                </View>
              )}
            </View>
          }
        />
      </PullRefresh>
      <UndoBar bottom={toastLift} />
    </View>
  );
}

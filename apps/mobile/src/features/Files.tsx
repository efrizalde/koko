import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, View, useWindowDimensions } from "react-native";
import Animated, {
  LinearTransition,
  ReduceMotion,
} from "react-native-reanimated";
import type { FileEntry, Project } from "../state/protocol";
import { activeEnvironment, errorText, rpc, threadMachine } from "../state/runtime";
import {
  directoryMissKey,
  permanentMissKind,
  sharedNegativeCache,
} from "../../../../packages/koko-client/src/negativeCache";
import { Empty, ErrorBanner, T } from "../ui/primitives";
import { SearchField } from "../ui/Search";
import { gutter, space } from "../ui/theme";
import { Working } from "../ui/Working";
import { FileTreeRow, flattenItems } from "../components/beui/FileTree";
import { Segmented } from "../ui/Segmented";
import { useFileSort } from "../state/fileSort";
import { FILE_SORTS, hasChangeTimes, sortFileEntries } from "../state/fileSortModel";
import {
  fileFolderStale,
  reachableExpandedFolders,
  staleFileFolders,
} from "../state/fileListRefreshModel";

export function Files({
  project,
  threadId,
  reveal,
  active = true,
}: {
  project: Project;
  threadId?: string;
  reveal?: string;
  // The inspector keeps this pane mounted under other tabs; only the tab on
  // screen catches up, and it does so when it becomes the tab on screen.
  active?: boolean;
}) {
  const [folders, setFolders] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const { width } = useWindowDimensions();
  const { fileSort, setFileSort } = useFileSort(project.id);
  // Catch-up bookkeeping: when each folder's last read started, and the
  // read already in flight for it, so returning never duplicates a request.
  const lastStartedAt = useRef(new Map<string, number>());
  const inflight = useRef(new Map<string, Promise<boolean>>());
  const projectId = useRef(project.id);
  projectId.current = project.id;
  const foldersRef = useRef(folders);
  foldersRef.current = folders;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const activeRef = useRef(active);
  activeRef.current = active;
  const focusedRef = useRef(false);

  // One folder read. A silent read is a catch-up reread: the rows already
  // on screen stay, with no spinner, and only fresh contents replace them.
  // A failed read keeps the previous listing and reports through the same
  // error banner either way.
  function load(
    path: string,
    silent = false,
    explicit = false,
  ): Promise<boolean> {
    const forProject = project.id;
    const key = `${forProject}\0${path}`;
    const pending = inflight.current.get(key);
    if (pending) return pending;
    // A deleted or denied folder is remembered at directory level for a
    // short window (#479), scoped to this account, device and project
    // path: focus, tab and foreground catch-ups serve the same error
    // instead of re-probing, while Retry and revealing a folder
    // (explicit) always ask again. Hits never renew the window, so a
    // restored folder is picked up on the first read after it expires.
    const account = activeEnvironment()?.id ?? "local";
    const missKey = directoryMissKey(
      threadMachine(threadId) ?? "local",
      `${forProject}/${path}`,
    );
    const remembered = sharedNegativeCache.lookup(account, missKey, explicit);
    if (remembered) {
      if (projectId.current === forProject) {
        const failure = Object.assign(
          new Error(
            remembered.kind === "permission"
              ? "Permission denied"
              : "No such directory",
          ),
          {
            data: {
              problem: { kind: remembered.kind, detail: path || forProject },
            },
          },
        );
        setError(errorText(failure, "open that folder"));
      }
      return Promise.resolve(false);
    }
    const probe = sharedNegativeCache.begin(account);
    lastStartedAt.current.set(path, Date.now());
    if (!silent) setLoading((s) => new Set(s).add(path));
    const read = (async () => {
      try {
        const result = await rpc("files.list", {
          project_id: forProject,
          path,
        });
        // The folder answered again: forget its miss at once, unless the
        // account changed while the read was in flight.
        if ((activeEnvironment()?.id ?? "local") === account)
          sharedNegativeCache.forget(account, missKey);
        if (projectId.current === forProject) {
          foldersRef.current = { ...foldersRef.current, [path]: result.entries };
          setFolders(foldersRef.current);
        }
        return true;
      } catch (e) {
        // Only a permanent miss is remembered; transient failures keep
        // their normal catch-up retry.
        const miss = permanentMissKind(e);
        if (miss) sharedNegativeCache.record(probe, missKey, miss);
        if (projectId.current === forProject)
          setError(errorText(e, "open that folder"));
        return false;
      } finally {
        inflight.current.delete(key);
        if (!silent)
          setLoading((s) => {
            const n = new Set(s);
            n.delete(path);
            return n;
          });
      }
    })();
    inflight.current.set(key, read);
    return read;
  }

  // Reread the root and the expanded folders still on screen, skipping any
  // read inside the freshness window unless forced by the retry. The root
  // goes first, so a folder deleted meanwhile is dropped from the reread
  // instead of failing it. Expansion, selection, scroll, and the search
  // text are never touched.
  async function refresh(force = false) {
    const due = force
      ? ["", ...expandedRef.current]
      : staleFileFolders(expandedRef.current, lastStartedAt.current, Date.now());
    if (!due.length) return;
    setError("");
    // A forced refresh is the error banner's Retry: it always asks, even
    // inside a remembered miss window. Catch-up rereads serve the window.
    if (due.includes("") && !(await load("", true, force))) return;
    const reachable = reachableExpandedFolders(
      foldersRef.current,
      expandedRef.current,
    );
    await Promise.all(
      due
        .filter((path) => path && reachable.has(path))
        .map((path) => load(path, true, force)),
    );
  }
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    lastStartedAt.current.clear();
    setError("");
    void load("");
    if (reveal) {
      setExpanded(new Set([reveal]));
      setSelected(reveal);
      // Revealing a folder is an explicit action: it asks even inside a
      // remembered miss window.
      void load(reveal, false, true);
    }
    // First read per project; catch-up rereads run from the focus, tab,
    // and foreground effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);
  // Coming back from a preview or another screen catches the list up.
  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      if (activeRef.current) void refreshRef.current();
      return () => {
        focusedRef.current = false;
      };
    }, []),
  );
  // The inspector tab coming on screen, and the app returning to the
  // foreground while this list is the one showing, catch up the same way.
  useEffect(() => {
    if (active && focusedRef.current) void refreshRef.current();
  }, [active]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && activeRef.current && focusedRef.current)
        void refreshRef.current();
    });
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    let alive = true;
    if (!query.trim()) return;
    const timer = setTimeout(() => {
      void rpc("files.search", {
        project_id: project.id,
        query: query.trim(),
        limit: 100,
      })
        .then((r) => {
          if (alive)
            setMatches(
              r.files.map((path) => ({ path, name: path, kind: "file" })),
            );
        })
        .catch((e) => {
          if (alive) setError(errorText(e, "load your files"));
        });
    }, 180);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, project.id]);
  // Sorting runs on loaded entries only and never refetches; search results
  // keep their relevance order. Expansion and selection are untouched.
  const sortedFolders = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(folders).map(([path, entries]) => [
          path,
          sortFileEntries(entries, fileSort),
        ]),
      ),
    [folders, fileSort],
  );
  const rows = useMemo(
    () =>
      flattenItems(
        query.trim() ? matches : (sortedFolders[""] ?? []),
        expanded,
        sortedFolders,
      ),
    [query, matches, sortedFolders, expanded],
  );
  const noChangeTimes =
    fileSort === "recent" &&
    !!folders[""]?.length &&
    !hasChangeTimes(folders[""]);
  return (
    <Animated.FlatList
      itemLayoutAnimation={LinearTransition.springify()
        .duration(250)
        .dampingRatio(1)
        .reduceMotion(ReduceMotion.System)}
      style={{ flex: 1 }}
      contentContainerStyle={{ flexGrow: 1, paddingHorizontal: gutter(width) - space.md, paddingBottom: space["2xl"] }}
      keyboardDismissMode="on-drag"
      data={rows}
      keyExtractor={(r) => r.item.path}
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={
        <View style={{ gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.md }}>
          <SearchField placeholder="Find a file" value={query} onChangeText={setQuery} />
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <T variant="code" tone="muted" numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1 }}>
              {query.trim() ? `Matches in ${project.name}` : project.name}
            </T>
            <View style={{ width: 196 }}>
              <Segmented
                compact
                label="Sort files"
                options={FILE_SORTS}
                value={fileSort}
                onChange={setFileSort}
              />
            </View>
          </View>
          {noChangeTimes && (
            <T variant="footnote" tone="muted">
              This computer doesn't report change times, so Recent sorts by name.
            </T>
          )}
          <ErrorBanner error={error} onRetry={() => void refresh(true)} />
        </View>
      }
      ListEmptyComponent={
        loading.has("") ? (
          <Working label="Loading files" />
        ) : (
          <Empty
            icon={query ? "magnifyingglass" : "folder.badge.gearshape"}
            title={query ? `No files match “${query.trim()}”` : "This folder is empty"}
            detail={query ? "Try part of the file name." : undefined}
          />
        )
      }
      renderItem={({ item: row }) => (
        <FileTreeRow
          row={row}
          expanded={expanded.has(row.item.path)}
          selected={selected === row.item.path}
          loading={loading.has(row.item.path)}
          onPress={() => {
            const entry = row.item;
            setSelected(entry.path);
            if (entry.kind === "directory") {
              setExpanded((s) => {
                const n = new Set(s);
                n.has(entry.path) ? n.delete(entry.path) : n.add(entry.path);
                return n;
              });
              if (!folders[entry.path] && !loading.has(entry.path)) {
                setError("");
                void load(entry.path);
              } else if (
                !expanded.has(entry.path) &&
                fileFolderStale(entry.path, lastStartedAt.current, Date.now())
              )
                // Reopening a folder read a while ago catches it up quietly.
                void load(entry.path, true);
            } else
              router.push({
                pathname: "/file",
                params: {
                  projectId: project.id,
                  path: entry.path,
                  ...(threadId ? { threadId } : {}),
                },
              });
          }}
        />
      )}
    />
  );
}

// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// What a Pal remembers (#248 §2): its own memory and About you (shared by every Pal), grouped as About you, Your
// preferences, Projects and References, newest first. Search uses the daemon's memory search. A tap opens the entry to
// read, edit or delete it. The list follows `memory.changed`, so a Pal's save shows up while it is open.
// With `projectId` it lists what that project's agents learned instead (Settings, Memory).
import { router, Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";
import { listMemory, searchMemory, subscribeMemoryChanges, usePal } from "../src/state/pals";
import { groupMemories, memoryChangeHits, memoryScope, plainSnippet, type MemoryScopeKey } from "../src/state/palsModel";
import type { MemoryEntrySummary, MemorySearchHit } from "../src/state/protocol";
import { problemFor } from "../src/state/runtime";
import type { ProblemModel } from "../src/state/problems";
import { Badge } from "../src/ui/Badge";
import { InsetGroup, ListRow, SectionHeader } from "../src/ui/List";
import { Empty, ErrorBanner, T } from "../src/ui/primitives";
import { SearchField } from "../src/ui/Search";
import { Segmented } from "../src/ui/Segmented";
import { space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";

/** "Today", else a short date. */
function dayLabel(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return "Today";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

export default function PalMemory() {
  const { palId, projectId, name } = useLocalSearchParams<{ palId?: string; projectId?: string; name?: string }>();
  const pal = usePal(palId);
  const { colors } = useTheme();
  const [key, setKey] = useState<MemoryScopeKey>(projectId ? "project" : "pal");
  const [entries, setEntries] = useState<MemoryEntrySummary[] | null>(null);
  const [hits, setHits] = useState<MemorySearchHit[] | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<ProblemModel | "">("");
  const [refreshing, setRefreshing] = useState(false);
  const token = useRef(0);
  const ownerId = projectId ?? palId ?? "";
  const scopeId = `${key}:${ownerId}`;

  const load = useCallback(async () => {
    const mine = ++token.current;
    try {
      const list = await listMemory(memoryScope(key, ownerId));
      if (mine === token.current) {
        setEntries(list);
        setError("");
      }
    } catch (e) {
      if (mine === token.current) setError(problemFor(e, "load the memories"));
    }
  }, [key, ownerId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );
  // Another scope starts from its own list, not the last one's.
  useEffect(() => setEntries(null), [key]);

  // A save by the Pal or another device re-reads the list (and the search, if one is open).
  useEffect(
    () =>
      subscribeMemoryChanges((change) => {
        if (memoryChangeHits(change, memoryScope(key, ownerId))) void load();
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scopeId, load],
  );

  // Search waits for a pause in typing.
  useEffect(() => {
    const text = query.trim();
    if (!text) {
      setHits(null);
      return;
    }
    let live = true;
    const handle = setTimeout(() => {
      void searchMemory(memoryScope(key, ownerId), text)
        .then((found) => {
          if (live) setHits(found);
        })
        .catch((e) => {
          if (live) setError(problemFor(e, "search the memories"));
        });
    }, 250);
    return () => {
      live = false;
      clearTimeout(handle);
    };
    // `entries` re-runs the search after a change.
  }, [query, key, ownerId, entries]);

  const open = (name: string) => router.push({ pathname: "/memory-entry", params: { scope: key, name, ...(palId ? { palId } : {}), ...(projectId ? { projectId } : {}) } });
  const memoryOff = key === "pal" && pal?.profile.capabilities?.memory === false;
  const groups = entries ? groupMemories(entries) : [];
  const palName = pal?.profile.name ?? "Pal";

  return (
    <>
      <Stack.Screen options={{ title: projectId ? (name ?? "Project memory") : "Memory", headerStyle: { backgroundColor: colors.grouped } }} />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        style={{ flex: 1, backgroundColor: colors.grouped }}
        contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space["3xl"], gap: space.md }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void load().finally(() => setRefreshing(false));
            }}
            tintColor={colors.secondary}
          />
        }
      >
        {projectId ? null : (
          <Segmented
            label="Whose memory"
            options={[
              { value: "pal", label: palName },
              { value: "user", label: "About you" },
            ]}
            value={key}
            onChange={(next) => {
              setKey(next);
              setQuery("");
            }}
          />
        )}
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          {key === "project" ? <Badge>Experimental</Badge> : null}
          <T variant="footnote" tone="muted" style={{ flexShrink: 1 }}>
            {key === "project" ? "Shared by every agent in this project." : key === "pal" ? `What ${palName} keeps for itself.` : "What every Pal knows about you."}
          </T>
        </View>
        {memoryOff ? (
          <T variant="footnote" tone="warning">
            Memory is off for this Pal. It keeps what is here but doesn't read or add to it.
          </T>
        ) : null}
        {entries && (entries.length > 0 || query) ? (
          <SearchField value={query} onChangeText={setQuery} placeholder="Search memories" fill={colors.surface} />
        ) : null}
        <ErrorBanner error={error} onRetry={() => void load()} />
        {hits ? (
          hits.length ? (
            <InsetGroup>
              {hits.map((hit) => (
                <ListRow
                  key={`${hit.scope.kind}:${hit.name}`}
                  title={hit.title}
                  subtitle={plainSnippet(hit.snippet) || hit.description || undefined}
                  subtitleLines={2}
                  meta={dayLabel(hit.updated_at)}
                  onPress={() => open(hit.name)}
                />
              ))}
            </InsetGroup>
          ) : (
            <Empty variant="inline" title={`No memories match “${query.trim()}”.`} />
          )
        ) : !entries ? (
          error ? null : <Working label="Loading memories" />
        ) : groups.length ? (
          groups.map((group) => (
            <View key={group.type}>
              <SectionHeader title={group.title} count={group.entries.length} inset first />
              <InsetGroup>
                {group.entries.map((entry) => (
                  <ListRow
                    key={entry.name}
                    title={entry.title}
                    subtitle={entry.description || undefined}
                    subtitleLines={2}
                    meta={dayLabel(entry.updated_at)}
                    onPress={() => open(entry.name)}
                  />
                ))}
              </InsetGroup>
            </View>
          ))
        ) : (
          <Empty
            icon="brain"
            title="Nothing remembered yet"
            detail={key === "project" ? "Rules you give, decisions, fixes and finished work show up here as agents work." : key === "pal" ? `${palName} saves what matters as you talk. Say "remember that" to ask.` : "Pals save what they learn about you here."}
          />
        )}
      </ScrollView>
    </>
  );
}

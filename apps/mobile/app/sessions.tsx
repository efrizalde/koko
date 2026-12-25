import { LoadingPlaceholder } from "../src/ui/MagicLoading";
import { useDockInset } from "../src/ui/useDockInset";
// Resume a session another coding agent saved on the computer.
import { router, Stack } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { Section } from "../src/features/settings/common";
import { type ProviderKind, type SavedSession } from "../src/state/protocol";
import { homeOf, shortPath } from "../src/state/projectList";
import { errorText, refresh, rpc } from "../src/state/runtime";
import { choiceMenu, choiceTarget, useMachineChoice } from "../src/state/machineChoice";
import { useProviders } from "../src/state/machineProviders";
import { machineClient } from "../src/state/machineRequests";
import {
  appendSavedSessionsPage,
  savedSessionsCursor,
  savedSessionsShowsEmpty,
  visibleSavedSessions,
  type SavedSessionsList,
} from "../src/state/savedSessionsModel";
import { relativeTime } from "../src/state/threadList";
import { ListRow } from "../src/ui/List";
import { Button, Empty, ErrorBanner, Page } from "../src/ui/primitives";
import { ProviderMark } from "../src/ui/ProviderMark";
import { ListSearch } from "../src/ui/Search";
import { space, useTheme } from "../src/ui/theme";

export default function Sessions() {
  const dockInset = useDockInset(true);
  const { colors } = useTheme();
  // The machine whose saved sessions are listed: the computer the phone is at, or another live one while it is away.
  const { choice, pick } = useMachineChoice();
  const target = choiceTarget(choice);
  const providers = useProviders(choice && !choice.primary ? { machineId: choice.machineId, reachable: choice.live } : undefined);
  const [provider, setProvider] = useState<ProviderKind>(
    () => providers.find((p) => p.available)?.kind ?? "claude-code",
  );
  const [query, setQuery] = useState("");
  // Rows carry the scope that loaded them, so a machine or agent switch hides
  // the previous rows in the same render instead of after the next load.
  const scope = `${choice?.machineId ?? ""}:${provider}`;
  const [list, setList] = useState<SavedSessionsList<SavedSession>>({
    scope: "",
    query: "",
    sessions: [],
    cursor: null,
  });
  const [error, setError] = useState<{ scope: string; message: string } | null>(null);
  const [busy, setBusy] = useState(true);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const loadRef = useRef(0);
  const sessions = visibleSavedSessions(list, scope);
  const cursor = savedSessionsCursor(list, scope, query);
  const scopedError = error?.scope === scope ? error.message : "";
  const agent = providers.find((p) => p.kind === provider);
  const unavailable = agent && !agent.available;
  useEffect(() => {
    loadRef.current += 1;
    if (unavailable) {
      setBusy(false);
      setList({ scope, query, sessions: [], cursor: null });
      return;
    }
    let alive = true;
    setBusy(true);
    const timer = setTimeout(() => {
      rpc("sessions.list", { provider, query: query || undefined }, target)
        .then((r) => {
          if (!alive) return;
          setList({ scope, query, sessions: r.sessions, cursor: r.next_cursor });
          setError(null);
        })
        .catch((e) => {
          if (!alive) return;
          // A failed scope change leaves no rows behind. A failed search in
          // the same scope keeps the rows already on screen.
          setList((current) =>
            current.scope === scope ? current : { scope, query, sessions: [], cursor: null },
          );
          setError({ scope, message: errorText(e, "load your sessions") });
        })
        .finally(() => alive && setBusy(false));
    }, 200);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [provider, query, unavailable, target, scope]);
  async function resume(session: SavedSession) {
    const resumeScope = scope;
    setBusy(true);
    try {
      const t = await rpc("sessions.resume", { provider: session.provider, session_id: session.id }, target);
      if (scopeRef.current !== resumeScope) return;
      await refresh(target);
      if (scopeRef.current !== resumeScope) return;
      router.replace({ pathname: "/thread/[id]", params: { id: t.id } });
    } catch (e) {
      if (scopeRef.current === resumeScope)
        setError({ scope: resumeScope, message: errorText(e, "resume that session") });
    } finally {
      if (scopeRef.current === resumeScope) setBusy(false);
    }
  }
  const more = () => {
    if (!cursor) return;
    const load = loadRef.current;
    const pageScope = scope;
    const pageQuery = query;
    setBusy(true);
    rpc("sessions.list", { provider, query: query || undefined, cursor }, target)
      .then((r) => {
        if (loadRef.current !== load) return;
        setList((current) =>
          appendSavedSessionsPage(current, pageScope, pageQuery, r.sessions, r.next_cursor),
        );
      })
      .catch((e) => {
        if (loadRef.current === load)
          setError({ scope: pageScope, message: errorText(e, "load more sessions") });
      })
      .finally(() => {
        if (loadRef.current === load) setBusy(false);
      });
  };
  return (
    <Page grouped bottomClearance={dockInset}>
      <Stack.Screen options={{ headerStyle: { backgroundColor: colors.grouped } }} />
      {Platform.OS === "ios" ? (
        <ListSearch value={query} onChangeText={setQuery} placeholder="Search title or project" />
      ) : (
        <View style={{ marginBottom: space.md }}>
          <ListSearch value={query} onChangeText={setQuery} placeholder="Search title or project" />
        </View>
      )}
      <Section first footer="Continue work you started in another coding agent.">
        {choice ? (
          <ListRow title="Machine" leading="laptopcomputer" value={choice.name} valueMenu={choiceMenu(choice, pick)} />
        ) : null}
        <ListRow
          title="Agent"
          leading={<ProviderMark kind={provider} size={20} />}
          value={agent?.display_name ?? provider}
          valueMenu={providers.map((p) => ({
            title: p.display_name,
            subtitle: p.available ? undefined : (p.unavailable_reason ?? "Not set up on your computer"),
            checked: p.kind === provider,
            onPress: () => setProvider(p.kind),
          }))}
        />
      </Section>
      <ErrorBanner error={scopedError} />
      {unavailable ? (
        <Empty
          icon="exclamationmark.circle"
          title={`${agent.display_name} isn't set up`}
          detail={agent.unavailable_reason ?? `Install ${agent.display_name} on your computer to resume its sessions.`}
        />
      ) : (busy || list.scope !== scope) && !sessions.length ? (
        <Section title="Sessions">
          <LoadingPlaceholder label="Loading sessions">
            {[0, 1, 2].map((key) => (
              <View key={key} style={{ paddingHorizontal: space.md, paddingVertical: space.md, gap: 8 }}>
                <View style={{ width: `${62 - key * 10}%`, height: 16, borderRadius: 8, backgroundColor: colors.raised }} />
                <View style={{ width: `${42 + key * 8}%`, height: 12, borderRadius: 6, backgroundColor: colors.muted + "55" }} />
              </View>
            ))}
          </LoadingPlaceholder>
        </Section>
      ) : savedSessionsShowsEmpty(sessions.length, scopedError) ? (
        <Empty
          icon="clock"
          title={query ? `No sessions match “${query}”` : "No sessions yet"}
          detail={query ? "Try another title or project." : `Sessions ${agent?.display_name ?? "this agent"} saves on your computer show up here.`}
        />
      ) : !sessions.length ? null : (
        <Section title="Sessions">
          {sessions.map((s) => (
            <ListRow
              key={s.id}
              title={s.title || "Untitled session"}
              subtitle={shortPath(s.cwd, homeOf(machineClient(target)?.info?.data_dir))}
              subtitleLines={1}
              meta={Number.isFinite(Date.parse(s.updated_at)) ? relativeTime(s.updated_at) : undefined}
              disabled={busy}
              onPress={() => void resume(s)}
            />
          ))}
        </Section>
      )}
      {cursor && !unavailable ? (
        <View style={{ marginTop: space.md }}>
          <Button role="plain" busy={busy} onPress={more}>
            Show more sessions
          </Button>
        </View>
      ) : null}
    </Page>
  );
}

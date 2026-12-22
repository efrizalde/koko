import { LoadingPlaceholder } from "../src/ui/MagicLoading";
import { useDockInset } from "../src/ui/useDockInset";
// Resume a session another coding agent saved on the computer.
import { router, Stack } from "expo-router";
import { useEffect, useState } from "react";
import { Platform, View } from "react-native";
import { Section } from "../src/features/settings/common";
import { type ProviderKind, type SavedSession } from "../src/state/protocol";
import { homeOf, shortPath } from "../src/state/projectList";
import { errorText, refresh, rpc } from "../src/state/runtime";
import { choiceMenu, choiceTarget, useMachineChoice } from "../src/state/machineChoice";
import { useProviders } from "../src/state/machineProviders";
import { machineClient } from "../src/state/machineRequests";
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
  const [sessions, setSessions] = useState<SavedSession[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const agent = providers.find((p) => p.kind === provider);
  const unavailable = agent && !agent.available;
  useEffect(() => {
    if (unavailable) {
      setBusy(false);
      setSessions([]);
      setCursor(null);
      return;
    }
    let alive = true;
    setBusy(true);
    const timer = setTimeout(() => {
      rpc("sessions.list", { provider, query: query || undefined }, target)
        .then((r) => {
          if (!alive) return;
          setSessions(r.sessions);
          setCursor(r.next_cursor);
          setError("");
        })
        .catch((e) => alive && setError(errorText(e, "load your sessions")))
        .finally(() => alive && setBusy(false));
    }, 200);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [provider, query, unavailable, target]);
  async function resume(session: SavedSession) {
    setBusy(true);
    try {
      const t = await rpc("sessions.resume", { provider: session.provider, session_id: session.id }, target);
      await refresh(target);
      router.replace({ pathname: "/thread/[id]", params: { id: t.id } });
    } catch (e) {
      setError(errorText(e, "resume that session"));
    } finally {
      setBusy(false);
    }
  }
  const more = () => {
    if (!cursor) return;
    setBusy(true);
    rpc("sessions.list", { provider, query: query || undefined, cursor }, target)
      .then((r) => {
        setSessions((s) => [...s, ...r.sessions]);
        setCursor(r.next_cursor);
      })
      .catch((e) => setError(errorText(e, "load more sessions")))
      .finally(() => setBusy(false));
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
      <ErrorBanner error={error} />
      {unavailable ? (
        <Empty
          icon="exclamationmark.circle"
          title={`${agent.display_name} isn't set up`}
          detail={agent.unavailable_reason ?? `Install ${agent.display_name} on your computer to resume its sessions.`}
        />
      ) : busy && !sessions.length ? (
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
      ) : !sessions.length ? (
        <Empty
          icon="clock"
          title={query ? `No sessions match “${query}”` : "No sessions yet"}
          detail={query ? "Try another title or project." : `Sessions ${agent?.display_name ?? "this agent"} saves on your computer show up here.`}
        />
      ) : (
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

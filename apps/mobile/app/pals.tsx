// Pals (#248): long-lived named agents, each with a personality, memory and one continuous conversation. Pinned first,
// then by last activity; one mark per row (waiting for you beats unread). A tap opens the Pal's conversation; a long
// press pins, hides, duplicates or deletes it. Hidden Pals come back with Show hidden.
import { router, Stack, useFocusEffect } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { FlatList, RefreshControl, View } from "react-native";
import { markWords, openPalChat, PalAvatar, PalMarkGlyph, palMenu } from "../src/features/Pals";
import { attentionSignals, useListState } from "../src/state/listState";
import { loadPals, usePals } from "../src/state/pals";
import { palMark, palSubtitle, sortPals } from "../src/state/palsModel";
import type { Pal, Thread } from "../src/state/protocol";
import { useLists } from "../src/state/useLists";
import { HeaderActions } from "../src/ui/ActionMenu";
import { ListRow } from "../src/ui/List";
import { Button, Empty, ErrorBanner } from "../src/ui/primitives";
import { space, useTheme } from "../src/ui/theme";
import { useDockInset } from "../src/ui/useDockInset";
import { Working } from "../src/ui/Working";

export default function PalsScreen() {
  const { colors } = useTheme();
  const dockInset = useDockInset();
  const state = usePals();
  const lists = useLists(null);
  const list = useListState();
  const [showHidden, setShowHidden] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const opening = useRef<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      void loadPals();
    }, []),
  );

  const threads = useMemo(() => new Map<string, Thread>(lists.threads.map((t) => [t.id, t])), [lists.threads]);
  const signals = attentionSignals(list);
  const pals = useMemo(() => sortPals(state.pals, showHidden), [state.pals, showHidden]);
  const anyHidden = state.pals.some((pal) => pal.hidden);

  const open = (pal: Pal) => {
    if (opening.current) return;
    opening.current = pal.id;
    void openPalChat(pal).finally(() => {
      opening.current = null;
    });
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Stack.Screen options={{ title: "Pals", headerLargeTitleEnabled: true }} />
      {state.supported !== false ? (
        <HeaderActions
          buttons={[{ icon: "plus", label: "New Pal", onPress: () => router.push("/pal-create") }]}
          menu={
            anyHidden
              ? { label: "Pal list options", items: [{ title: "Show hidden", checked: showHidden, onPress: () => setShowHidden((value) => !value) }] }
              : undefined
          }
        />
      ) : null}
      <FlatList
        contentInsetAdjustmentBehavior="automatic"
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: dockInset || space["3xl"] }}
        data={pals}
        keyExtractor={(pal) => pal.id}
        ListHeaderComponent={
          state.error ? (
            <View style={{ paddingHorizontal: space.lg, paddingVertical: space.sm }}>
              <ErrorBanner error={state.error} onRetry={() => void loadPals()} />
            </View>
          ) : null
        }
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void loadPals().finally(() => setRefreshing(false));
            }}
            tintColor={colors.secondary}
          />
        }
        ListEmptyComponent={
          !state.loaded ? (
            <Working label="Loading Pals" />
          ) : state.supported === false ? (
            <Empty icon="sparkle" title="Pals need a newer Koko" detail="Update Koko on your computer to use Pals." />
          ) : state.error ? null : (
            <Empty
              icon="sparkle"
              title="No Pals yet"
              detail="A Pal is a named agent with its own personality, memory and one ongoing chat."
              action={<Button onPress={() => router.push("/pal-create")}>New Pal</Button>}
            />
          )
        }
        renderItem={({ item: pal, index }) => {
          const mark = palMark(pal, threads, signals);
          const subtitle = palSubtitle(pal, mark);
          return (
            <ListRow
              title={pal.profile.name}
              subtitle={subtitle || undefined}
              subtitleLines={1}
              leading={<PalAvatar pal={pal} size={36} />}
              trailing={<PalMarkGlyph mark={mark} />}
              dimmed={pal.hidden}
              label={[pal.profile.name, pal.pinned ? "Pinned" : "", markWords(mark), subtitle].filter(Boolean).join(", ")}
              onPress={() => open(pal)}
              menu={palMenu(pal)}
              menuTitle={pal.profile.name}
              separator={index < pals.length - 1}
            />
          );
        }}
      />
    </View>
  );
}

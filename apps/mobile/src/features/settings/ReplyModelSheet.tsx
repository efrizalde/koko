import { useEffect, useState } from "react";
import { FlatList, ScrollView, View, useWindowDimensions } from "react-native";
import { searchModels } from "../../../../../packages/koko-client/src/models.ts";
import { loadAccounts, useAccounts } from "../../state/accounts";
import { settingsRpc } from "../../state/machineChoice";
import type { ProviderStatus } from "../../state/protocol";
import { replyModels } from "../../state/replyGeneration";
import { connectedReplyTarget, type ReplyModelPreference } from "../../state/replySuggestionsModel";
import { Busy } from "../../ui/Busy";
import { ListRow, ListSurface } from "../../ui/List";
import { PickerSheet } from "../../ui/PickerSheet";
import { ProviderMark } from "../../ui/ProviderMark";
import { SearchField } from "../../ui/Search";
import { SheetGrabber } from "../../ui/Sheet";
import { IconButton, T } from "../../ui/primitives";
import { space, useTheme } from "../../ui/theme";
import { combinedProviderRows, type ProviderAccountRow } from "../modelPickerModel";
import { selectableProviders } from "../../../../../packages/koko-client/src/unifiedProviders.ts";

type Source = ProviderAccountRow | "openrouter";
type Props = {
  machine?: string;
  providers: ProviderStatus[];
  choice: ReplyModelPreference;
  savedKey: boolean;
  onSelect: (value: ReplyModelPreference) => void;
  onClose: () => void;
};

export function ReplyModelSheet({ machine, providers, choice, savedKey, onSelect, onClose }: Props) {
  const { accounts } = useAccounts();
  const [source, setSource] = useState<Source>();
  const { height } = useWindowDimensions();
  const current = connectedReplyTarget(choice, machine);
  const rows = combinedProviderRows({
    providers: selectableProviders(providers, current?.provider ?? null), accounts, currentKind: current?.provider ?? "", currentInstance: current?.instance ?? "",
    ran: true,
  });
  useEffect(() => {
    if (machine) void loadAccounts();
  }, [machine]);

  function select(value: ReplyModelPreference) {
    onSelect(value);
    onClose();
  }

  const back = () => setSource(undefined);
  const account = source && source !== "openrouter" ? rows.find(row => row.key === source.key) : undefined;
  const routerSelected = choice !== "on-device" && choice.provider === "openrouter";
  return (
    <PickerSheet visible onClose={onClose} onBack={source ? back : onClose}>
      <SheetGrabber />
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, minHeight: 52 }}>
        {source && <IconButton label="Back to providers" name="chevron.left" onPress={back} />}
        <View style={{ flex: 1, paddingHorizontal: space.sm }}>
          <T variant="headline" accessibilityRole="header" numberOfLines={1}>
            {!source ? "Choose provider" : source === "openrouter" ? "OpenRouter" : source.providerName}
          </T>
          {account?.accountChip && <T variant="footnote" tone="secondary" numberOfLines={1}>{account.accountChip}</T>}
        </View>
        <IconButton label="Close model picker" name="xmark" onPress={onClose} />
      </View>
      <ListSurface color="transparent">
        {!source ? (
          <ScrollView style={{ flexShrink: 1, maxHeight: height * 0.65 }} contentContainerStyle={{ paddingBottom: space.md }}>
            <ListRow title="Local" leading="cpu.fill" subtitle="On device, 0 tokens" checked={choice === "on-device"}
              onPress={() => select("on-device")} separator />
            {machine && rows.length ? rows.map(row => (
              <ListRow key={row.key} title={row.providerName} leading={<ProviderMark kind={row.kind} size={20} />}
                subtitle={[row.accountChip, row.subtitle].filter(Boolean).join(" / ") || undefined}
                checked={row.active} chevron disabled={row.disabled} separator onPress={() => setSource(row)} />
            )) : (
              <T variant="footnote" tone="secondary" style={{ padding: space.lg }}>
                Connect a computer with a supported agent to see more providers.
              </T>
            )}
            <ListRow title="OpenRouter" leading={<ProviderMark kind="openrouter" />} subtitle={savedKey ? "Saved API key" : "Requires a separate API key"}
              checked={routerSelected} chevron onPress={() => setSource("openrouter")} />
          </ScrollView>
        ) : source === "openrouter" ? (
          <ModelList models={routerModels} selected={routerSelected ? choice.id : undefined}
            onPick={id => select({ provider: "openrouter", id })} />
        ) : machine && account && !account.disabled ? (
          <AccountModels key={account.key} account={account} selected={account.active ? current?.id : undefined}
            onPick={id => select({ provider: account.kind, instance: account.instance, machine, id })} />
        ) : (
          <ListRow title="Account unavailable" subtitle="Choose another provider" onPress={back} />
        )}
      </ListSurface>
    </PickerSheet>
  );
}

type ModelRow = { id: string; display_name: string; provider?: string | null };
type Selection = { selected?: string; onPick: (id: string) => void };
const routerModels = replyModels.map(({ id, name }) => ({ id, display_name: name }));

function AccountModels({ account, ...props }: Selection & { account: ProviderAccountRow }) {
  const { colors } = useTheme();
  const [models, setModels] = useState<ModelRow[]>();
  const [attempt, retry] = useState(0);
  const { kind, instance } = account;
  useEffect(() => {
    let canceled = false;
    setModels(undefined);
    void settingsRpc("providers.accounts.catalog", { provider: { kind, instance } })
      .then(status => {
        if (!canceled) setModels(status.kind === kind && status.available ? status.models ?? [] : []);
      })
      .catch(() => { if (!canceled) setModels([]); });
    return () => { canceled = true; };
  }, [kind, instance, attempt]);
  if (!models) return <View style={{ padding: space.xl }}><Busy color={colors.secondary} accessibilityLabel="Loading models" /></View>;
  if (!models.length) return <ListRow title="No models available" subtitle="Tap to retry" onPress={() => retry(n => n + 1)} />;
  return <ModelList models={models} {...props} />;
}

function ModelList({ models, selected, onPick }: Selection & { models: ModelRow[] }) {
  const [query, setQuery] = useState("");
  const { height } = useWindowDimensions();
  return (
    <View style={{ flexShrink: 1, maxHeight: height * 0.65 }}>
      {models.length > 6 && (
        <View style={{ paddingHorizontal: space.lg, paddingBottom: space.sm }}>
          <SearchField value={query} onChangeText={setQuery} placeholder="Search models" />
        </View>
      )}
      <FlatList data={searchModels(models, query)} keyExtractor={item => item.id}
        keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: space.md }}
        ListEmptyComponent={<T tone="secondary" style={{ padding: space.lg }}>No matching models</T>}
        renderItem={({ item }) => (
          <ListRow title={item.display_name || item.id} titleLines={2} subtitle={item.provider || undefined}
            checked={item.id === selected} onPress={() => onPick(item.id)} />
        )} />
    </View>
  );
}

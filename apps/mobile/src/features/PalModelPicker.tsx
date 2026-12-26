// Agent, effort and model rows for a Pal (#248), shared by its model setting and New Pal. Nothing is picked until the
// person picks it.
import { useState } from "react";
import { View } from "react-native";
import { findModel, modelChoices } from "../../../../packages/koko-client/src/models";
import type { PalModel, ProviderKind } from "../state/protocol";
import { useApp } from "../state/runtime";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../ui/List";
import { ProviderMark } from "../ui/ProviderMark";
import { SearchField } from "../ui/Search";
import { space, useTheme } from "../ui/theme";

export function PalModelPicker({
  value,
  busy,
  onChange,
}: {
  value: PalModel | null;
  busy: boolean;
  /** `done` is false for an effort change, which keeps the picker open. */
  onChange: (model: PalModel, done: boolean) => void;
}) {
  const app = useApp();
  const { colors } = useTheme();
  const chosen = value?.provider || value?.model ? value : null;
  const available = app.providers.filter((provider) => provider.available);
  const [picked, setKind] = useState<ProviderKind | undefined>(chosen?.provider?.kind);
  const kind = picked ?? available[0]?.kind;
  const [query, setQuery] = useState("");
  const provider = app.providers.find((item) => item.kind === kind);
  const sameAgent = chosen?.provider?.kind === kind;
  const { models, customId } = modelChoices(provider?.models ?? [], sameAgent ? chosen?.model : null, query);
  const selected = sameAgent && chosen?.model ? (findModel(provider?.models ?? [], chosen.model)?.id ?? chosen.model) : null;
  const efforts = (sameAgent && chosen?.model ? findModel(provider?.models ?? [], chosen.model)?.efforts : null) ?? [];
  const instance = (k: ProviderKind) => {
    const instances = app.providers.find((item) => item.kind === k)?.instances ?? [];
    return instances.includes("default") ? "default" : (instances[0] ?? "default");
  };
  const effortWord = (effort: string | null | undefined) => (effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : "Default");

  return (
    <View>
      <SectionHeader title="Agent" inset />
      <InsetGroup>
        {available.map((item) => (
          <ListRow
            key={item.kind}
            title={item.display_name}
            leading={<ProviderMark kind={item.kind} size={22} />}
            checked={kind === item.kind}
            disabled={busy}
            onPress={() => {
              setKind(item.kind);
              setQuery("");
            }}
          />
        ))}
        {sameAgent && efforts.length > 0 ? (
          <ListRow
            title="Reasoning effort"
            leading="gauge.with.dots.needle.33percent"
            value={effortWord(chosen?.effort)}
            valueMenu={["", ...efforts].map((effort) => ({
              title: effortWord(effort),
              checked: (chosen?.effort ?? "") === effort,
              onPress: () => onChange({ ...chosen, effort: effort || null }, false),
            }))}
            disabled={busy}
          />
        ) : null}
      </InsetGroup>
      <SectionHeader title="Model" inset />
      <View style={{ gap: space.sm }}>
        <SearchField value={query} onChangeText={setQuery} placeholder="Search models" fill={colors.surface} />
        <InsetGroup>
          {models
            .filter((model) => model.id)
            .map((model) => (
              <ListRow
                key={model.id}
                title={model.display_name}
                subtitle={model.description ?? undefined}
                checked={selected === model.id}
                disabled={busy || !kind}
                onPress={() => kind && onChange({ provider: { kind, instance: instance(kind) }, model: model.id, effort: model.default_effort ?? null }, true)}
              />
            ))}
        </InsetGroup>
        {customId ? (
          <InsetGroup>
            <ListRow
              title={`Use “${customId}”`}
              mono
              subtitle="Custom model ID"
              leading="cpu"
              disabled={busy || !kind}
              onPress={() => kind && onChange({ provider: { kind, instance: instance(kind) }, model: customId }, true)}
            />
          </InsetGroup>
        ) : null}
      </View>
      <SectionFooter inset>Search, or type an exact model ID. The Pal uses it from its next turn.</SectionFooter>
    </View>
  );
}

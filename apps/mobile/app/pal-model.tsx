// The model a Pal runs on (#248): the computer's default, or an agent, a model and an effort, chosen as the project
// Coordinator's model is (`coordinator-model.tsx`). Each choice saves at once against the Pal's current version; a
// newer copy saved meanwhile is read back and the choice is asked for again.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { findModel, modelChoices } from "../../../packages/koko-client/src/models";
import { refreshPal, updatePal, usePal } from "../src/state/pals";
import { isConflict } from "../src/state/palsModel";
import type { PalCapabilities, PalModel, ProviderKind } from "../src/state/protocol";
import { errorText, useApp } from "../src/state/runtime";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../src/ui/List";
import { ErrorBanner, IconButton, T } from "../src/ui/primitives";
import { ProviderMark } from "../src/ui/ProviderMark";
import { SearchField } from "../src/ui/Search";
import { space, useTheme } from "../src/ui/theme";

const DEFAULT_CAPABILITIES: PalCapabilities = { memory: true, tasks: true, automations: true, own_skills: true, model: {} };

export default function PalModelScreen() {
  const { palId } = useLocalSearchParams<{ palId?: string }>();
  const pal = usePal(palId);
  const app = useApp();
  const { colors } = useTheme();
  const current = pal?.profile.capabilities?.model ?? null;
  const chosen = current?.provider || current?.model ? current : null;
  const available = app.providers.filter((provider) => provider.available);
  const [kind, setKind] = useState<ProviderKind | undefined>(chosen?.provider?.kind ?? available[0]?.kind);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const provider = app.providers.find((item) => item.kind === kind);
  const sameAgent = chosen?.provider?.kind === kind;
  const { models, customId } = modelChoices(provider?.models ?? [], sameAgent ? chosen?.model : null, query);
  const selected = sameAgent && chosen?.model ? (findModel(provider?.models ?? [], chosen.model)?.id ?? chosen.model) : null;
  const efforts = (sameAgent && chosen?.model ? findModel(provider?.models ?? [], chosen.model)?.efforts : null) ?? [];
  const instance = (k: ProviderKind) => {
    const instances = app.providers.find((item) => item.kind === k)?.instances ?? [];
    return instances.includes("default") ? "default" : (instances[0] ?? "default");
  };

  const save = async (model: PalModel, close = true) => {
    if (!pal || busy) return;
    setBusy(true);
    setError("");
    try {
      const capabilities = { ...DEFAULT_CAPABILITIES, ...pal.profile.capabilities, model };
      await updatePal({ pal_id: pal.id, expected_version: pal.version, capabilities });
      if (close) router.back();
    } catch (e) {
      if (isConflict(e)) {
        await refreshPal(pal.id).catch(() => null);
        setError("This Pal changed somewhere else. Its newest settings are shown; choose again.");
      } else setError(errorText(e, "save the model"));
    } finally {
      setBusy(false);
    }
  };
  const effortWord = (value: string | null | undefined) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : "Default");

  return (
    <>
      <Stack.Screen
        options={{
          title: "Model",
          headerStyle: { backgroundColor: colors.grouped },
          headerRight: () => <IconButton name="xmark" label="Close" onPress={() => router.back()} />,
        }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1, backgroundColor: colors.grouped }}
        contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space["3xl"] }}
      >
        <ErrorBanner error={error} />
        {!pal ? (
          <T tone="secondary">This Pal is gone. Close this and open the Pals list again.</T>
        ) : (
          <>
            <InsetGroup>
              <ListRow
                title="Use the default"
                subtitle="Follow the computer's default agent and model."
                checked={!chosen}
                disabled={busy}
                onPress={() => void save({})}
              />
            </InsetGroup>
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
                    onPress: () => void save({ ...chosen, effort: effort || null }, false),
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
                      onPress={() => kind && void save({ provider: { kind, instance: instance(kind) }, model: model.id, effort: model.default_effort ?? null })}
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
                    onPress={() => kind && void save({ provider: { kind, instance: instance(kind) }, model: customId })}
                  />
                </InsetGroup>
              ) : null}
            </View>
            <SectionFooter inset>Search, or type an exact model ID. The Pal uses it from its next session.</SectionFooter>
          </>
        )}
      </ScrollView>
    </>
  );
}

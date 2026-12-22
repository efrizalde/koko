import { useEffect, useState, useSyncExternalStore } from "react";
import { TextInput, View } from "react-native";
import { ModelPickerSheet } from "../ModelPickerSheet";
import { accountLabel } from "../../state/accountLabel";
import { settingsClient, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { useSettingsProviders } from "../../state/machineProviders";
import { machineHub } from "../../state/runtime";
import { providerDisplayName } from "../../state/protocol";
import { isConnectedReplyModel, replyProviders } from "../../state/replySuggestionsModel";
import { replyModels } from "../../state/replyGeneration";
import { useReplySuggestionSettings } from "../../state/replySuggestions";
import { hasReplyKey, replyPool, saveReplyKey } from "../../state/useGeneratedReplies";
import { ListRow } from "../../ui/List";
import { Button } from "../../ui/primitives";
import { space, useTheme } from "../../ui/theme";
import { Section, ToggleRow } from "./common";

export function ReplySettings() {
  const prefs = useReplySuggestionSettings();
  const { colors } = useTheme();
  const stats = useSyncExternalStore(replyPool.subscribe, replyPool.snapshot, replyPool.snapshot);
  const [key, setKey] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [picker, setPicker] = useState(false);
  const choice = prefs.model;
  const machine = useSettingsChoice()?.machineId ?? machineHub().primaryMachineId;
  const supported = settingsClient()?.info?.features?.includes("thread.suggest_replies.v1");
  const providers = useSettingsProviders().filter(p => p.available && replyProviders.some(kind => kind === p.kind));
  const connected = isConnectedReplyModel(choice) ? choice : undefined;
  const current = connected && connected.machine === machine ? connected : undefined;
  const active = current && providers.find(p => p.kind === current.provider);
  const name = active?.models?.find(m => m.id === current?.id)?.display_name ?? current?.id;
  const live = useSettingsLive();
  const canPick = live && !!machine && providers.length > 0;
  const hint = connected && !current ? "This model runs only on its original computer. Other computers use local suggestions."
    : !canPick ? "Connect a computer with a supported agent."
    : !supported ? "Update Koko on this computer to generate replies. Local suggestions are active."
    : "Visible cards use the selected account on this computer. Only the latest reply preview and optional casing preference are sent. Provider charges or usage limits may apply.";
  const selected = choice !== "on-device" && choice.provider === "openrouter"
    ? replyModels.find(m => m.id === choice.id) : undefined;
  useEffect(() => {
    void hasReplyKey().then(setSaved).catch(() => setError("Secure storage unavailable."));
  }, []);

  async function store(value: string) {
    setBusy(true);
    setError("");
    try {
      await saveReplyKey(value);
      setSaved(!!value);
      setKey("");
      if (!value && selected) prefs.setModel("on-device");
    } catch {
      setError("Couldn’t update the key. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Section first footer={connected ? hint : selected
        ? "Visible cards send up to 600 characters to OpenRouter and the model provider. Offline or unavailable? Local rules take over."
        : "On device uses local rules and costs 0 tokens. A connected model receives the latest reply preview and may use your plan or credits."}>
        <ToggleRow title="Suggest replies" value={prefs.enabled} onChange={prefs.setEnabled} />
        <ListRow title="Model" value={name ?? (connected ? "Other computer" : selected?.name ?? "On device")}
          subtitle={current ? [providerDisplayName(current.provider), accountLabel(current.instance, true)].join(" / ")
            : selected ? "OpenRouter" : canPick ? "Choose from connected agents" : hint}
          disabled={!canPick || !prefs.enabled} onPress={() => setPicker(true)} />
        {choice !== "on-device" && <ListRow title="Use on-device suggestions" value="0 tokens"
          onPress={() => prefs.setModel("on-device")} />}
      </Section>
      {picker && machine && (
        <ModelPickerSheet key={machine} visible onClose={() => setPicker(false)}
          replyPicker={{
            providers,
            initial: current && active ? { kind: current.provider, instance: current.instance, model: current.id } : undefined,
            onApply: (provider, instance, id) => prefs.setModel({ provider, instance, id, machine }),
          }} />
      )}
      <Section title="Optional" footer={selected && !saved ? "Using local suggestions until you save a key." : undefined}>
        <ListRow title="OpenRouter" value={selected?.name ?? "Use a separate key"}
          valueMenu={replyModels.map(m => ({
            title: m.name, subtitle: "OpenRouter credits", checked: selected?.id === m.id,
            onPress: () => prefs.setModel({ provider: "openrouter", id: m.id }),
          }))} />
      </Section>
      {(selected || saved) && (
        <Section title="OpenRouter" footer={error || "Key stored on this phone. Price ceiling per million tokens is $0.20 input and $1 output. Each request allows 128 output tokens."}>
          {saved ? (
            <ListRow title="Remove saved key" disabled={busy} onPress={() => void store("")} />
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, gap: space.sm }}>
              <TextInput secureTextEntry autoCorrect={false} autoCapitalize="none" value={key}
                editable={!busy} onChangeText={setKey} placeholder="OpenRouter API key"
                accessibilityLabel="OpenRouter API key" placeholderTextColor={colors.muted}
                style={{ flex: 1, minHeight: 52, color: colors.ink }} />
              <Button size="medium" role="tinted" disabled={!key.trim() || busy} onPress={() => void store(key.trim())}>Save</Button>
            </View>
          )}
        </Section>
      )}
      <Section title="This app session" footer="Only suggestion requests count here. Cache hits and local replies use 0 extra tokens. Failed or stopped requests may still incur charges.">
        <ListRow title="Reported tokens" value={stats.unknown ? (stats.tokens ? stats.tokens + "+" : "Unknown") : String(stats.tokens)}
          subtitle={stats.unknown ? stats.unknown + " requests without token counts" : undefined} />
        <ListRow title="Requests" value={String(stats.calls)} subtitle={stats.failures ? stats.failures + " failed or stopped" : undefined} />
        <ListRow title="Cache hits" value={String(stats.hits)} />
      </Section>
      <Section title="Writing style" footer="This phone stores style counts and common phrases from a fixed list. Only a casing preference goes to the model when enabled.">
        <ToggleRow title="Learn my style" value={prefs.personalization} onChange={prefs.setPersonalization} disabled={!prefs.enabled} />
        <ListRow title="Reset learned style" disabled={!prefs.profileSamples} onPress={prefs.resetProfile} />
      </Section>
    </>
  );
}

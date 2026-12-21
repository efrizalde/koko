import { useSettingsProviders } from "../../state/machineProviders";
import { useReplySuggestionSettings } from "../../state/replySuggestions";
import { ListRow } from "../../ui/List";
import { ProviderMark } from "../../ui/ProviderMark";
import { Section, ToggleRow } from "./common";

export function ReplySettings() {
  const prefs = useReplySuggestionSettings();
  const providers = useSettingsProviders();
  const choice = prefs.model;
  const selected = choice === "on-device" ? undefined : providers.find(p => p.kind === choice.provider);
  const label = choice === "on-device" ? "On device" :
    selected?.models?.find(m => m.id === choice.id)?.display_name || choice.id;
  const groups = providers.flatMap(p => {
    const models = (p.models ?? []).filter(m => m.id);
    if (!p.available || !models.length) return [];
    return [{
      title: p.display_name,
      leading: <ProviderMark kind={p.kind} size={20} />,
      children: models.map(m => ({
        title: m.display_name || m.id,
        checked: choice !== "on-device" && choice.provider === p.kind && choice.id === m.id,
        onPress: () => prefs.setModel({ provider: p.kind, id: m.id }),
      })),
    }];
  });

  return (
    <>
      <Section first footer={choice === "on-device"
        ? "Suggestions use local rules and cost no tokens. Sending a reply uses the thread’s agent."
        : "Preference saved only. AI generation isn’t connected yet. Suggestions still run on this phone and use no tokens."}>
        <ListRow title="Preferred model" value={label}
          subtitle={choice === "on-device" ? undefined : selected?.display_name ?? choice.provider}
          valueMenu={[
            { title: "On device", subtitle: "Local rules", checked: choice === "on-device", onPress: () => prefs.setModel("on-device") },
            ...groups,
          ]} />
        <ToggleRow title="Suggest replies" value={prefs.enabled} onChange={prefs.setEnabled} />
      </Section>
      <Section title="Writing style" footer="This phone stores style counts and common phrases from a fixed list. Resetting clears that history.">
        <ToggleRow title="Learn my style" value={prefs.personalization} onChange={prefs.setPersonalization} disabled={!prefs.enabled} />
        <ListRow title="Reset learned style" disabled={!prefs.profileSamples} onPress={prefs.resetProfile} />
      </Section>
    </>
  );
}

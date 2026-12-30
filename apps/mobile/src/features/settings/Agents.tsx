// Agents: the coding agents installed on the computer, their updates, and each
// one's executable, model and environment (on its own page).
import { router } from "expo-router";
import { useEffect, useState } from "react";
import type { HarnessUpdate } from "../../state/protocol";
import { audioSupportRows, imageSupportRows, withAudioSupport, withImageSupport } from "../../../../../packages/koko-client/src/imageSupport";
import { errorText } from "../../state/runtime";
import { settingsRpc, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { useSettingsProviders } from "../../state/machineProviders";
import { saveSettings, useSettings } from "../../state/settings";
import { ListRow } from "../../ui/List";
import { ErrorBanner } from "../../ui/primitives";
import { ProviderMark } from "../../ui/ProviderMark";
import { Section, ToggleRow, WithSettings } from "./common";
import { harnessUpdateLabel } from "./labels";
import { selectableProviders } from "../../../../../packages/koko-client/src/unifiedProviders";

/** The harness update list, read once per page. */
export function useHarnessUpdates() {
  const online = useSettingsLive();
  const machine = useSettingsChoice()?.machineId;
  const [updates, setUpdates] = useState<HarnessUpdate[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!online) return;
    let live = true;
    settingsRpc("harness_updates.list", {})
      .then((result) => live && setUpdates(result.updates))
      .catch((e) => live && setError(errorText(e, "load the agent updates")));
    return () => {
      live = false;
    };
  }, [online, machine]);
  return { updates, setUpdates, error };
}

export function AgentsSettings() {
  return (
    <WithSettings>
      <AgentsBody />
    </WithSettings>
  );
}

function AgentsBody() {
  const providers = selectableProviders(useSettingsProviders());
  const { settings: current } = useSettings();
  const settings = current!;
  const { updates, error } = useHarnessUpdates();
  const installed = providers.filter((p) => p.available);
  const missing = providers.filter((p) => !p.available);
  const row = (provider: (typeof providers)[number]) => {
    const update = updates.find((u) => u.kind === provider.kind);
    return (
      <ListRow
        key={provider.kind}
        title={provider.display_name}
        subtitle={
          provider.available
            ? [provider.version, update && update.status !== "current" && update.status !== "not_checked" ? harnessUpdateLabel(update.status) : null]
                .filter(Boolean)
                .join(" · ") || "Installed"
            : (provider.unavailable_reason ?? "Not installed on this computer")
        }
        subtitleLines={2}
        leading={<ProviderMark kind={provider.kind} size={22} />}
        chevron
        onPress={() => router.push({ pathname: "/settings-agent", params: { kind: provider.kind } })}
      />
    );
  };
  return (
    <>
      <ErrorBanner error={error} />
      <Section title="Installed" first>
        {installed.map(row)}
      </Section>
      {missing.length ? (
        <Section title="Not installed" footer="Install an agent on your computer, then come back.">
          {missing.map(row)}
        </Section>
      ) : null}
      <ImageSupportSection />
      <AudioSupportSection />
      <Section
        title="Updates"
        footer="Checks daily and installs when an agent's turns and background work are finished. Custom executables stay under your control."
      >
        <ToggleRow
          title="Update agents automatically"
          value={settings.auto_update_harnesses}
          onChange={(value) => void saveSettings({ ...settings, auto_update_harnesses: value })}
        />
      </Section>
    </>
  );
}

/** Models reported text-only: image attachments stop before sending until support is declared here. */
function ImageSupportSection() {
  const providers = useSettingsProviders();
  const { settings } = useSettings();
  if (!settings) return null;
  const rows = imageSupportRows(providers, settings.providers);
  if (!rows.length) return null;
  return (
    <Section
      title="Image support"
      footer="These models are reported as unable to see images, so image attachments stop before sending. Declare support when the report is wrong; it applies to the next send."
    >
      {rows.map((row) => (
        <ToggleRow
          key={`${row.kind}:${row.modelId}`}
          title={row.modelName}
          subtitle={`${row.providerName} · ${row.override === null ? "Reported text-only" : row.effective ? "Declared able to see images" : "Declared text-only"}`}
          value={row.effective}
          onChange={(value) => {
            const provider = settings.providers[row.kind] ?? { env: {} };
            const model_image_input = withImageSupport(provider.model_image_input, row.modelId, row.reported, value, row.resolvedId);
            void saveSettings({ ...settings, providers: { ...settings.providers, [row.kind]: { ...provider, model_image_input } } });
          }}
        />
      ))}
    </Section>
  );
}

/** Models reported unable to hear audio: audio attachments stop before sending until support is declared here. */
function AudioSupportSection() {
  const providers = useSettingsProviders();
  const { settings } = useSettings();
  if (!settings) return null;
  const rows = audioSupportRows(providers, settings.providers);
  if (!rows.length) return null;
  return (
    <Section
      title="Audio support"
      footer="These models are reported as unable to hear audio, so audio attachments stop before sending. Declare support when the report is wrong; it applies to the next send."
    >
      {rows.map((row) => (
        <ToggleRow
          key={`${row.kind}:${row.modelId}`}
          title={row.modelName}
          subtitle={`${row.providerName} · ${row.override === null ? "Reported unable to hear audio" : row.effective ? "Declared able to hear audio" : "Declared unable to hear audio"}`}
          value={row.effective}
          onChange={(value) => {
            const provider = settings.providers[row.kind] ?? { env: {} };
            const model_audio_input = withAudioSupport(provider.model_audio_input, row.modelId, row.reported, value, row.resolvedId);
            void saveSettings({ ...settings, providers: { ...settings.providers, [row.kind]: { ...provider, model_audio_input } } });
          }}
        />
      ))}
    </Section>
  );
}

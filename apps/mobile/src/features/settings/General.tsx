// General: what a new thread starts with, and how agents behave on this computer.
import { ASK_DEADLINE_DEFAULTS, askDeadlineOptions } from "../../../../../packages/koko-client/src/requestCards";
import { ARCHIVE_SETTLED_AFTER_CHOICES, OLDER_AFTER_CHOICES, archiveSettledAfter, olderAfter } from "../../../../../packages/koko-client/src/older";
import { ACP_IDLE_LIMIT_CHOICES, acpIdleLimit, acpIdleLimitHint } from "../../../../../packages/koko-client/src/acpIdleLimit";
import { providerDisplayName, type Settings } from "../../state/protocol";
import { useSettingsProviders } from "../../state/machineProviders";
import { saveSettings, useSettings } from "../../state/settings";
import { setOpenAtLastMessage, useOpenAtLastMessage } from "../../state/openAtLast";
import { ListRow } from "../../ui/List";
import { ProviderMark } from "../../ui/ProviderMark";
import { Section, ToggleRow, WithSettings } from "./common";
import { PERMISSION_LABELS, permissionLabel } from "./labels";
import { savedProvider, selectableProviders } from "../../../../../packages/koko-client/src/unifiedProviders";

export function GeneralSettings() {
  return (
    <WithSettings>
      <GeneralBody />
    </WithSettings>
  );
}

function GeneralBody() {
  const providers = useSettingsProviders();
  const { settings: current } = useSettings();
  const settings = current!;
  const set = (patch: Partial<Settings>) => void saveSettings({ ...settings, ...patch });
  const openAtLast = useOpenAtLastMessage();
  const agents = selectableProviders(providers);
  const provider = savedProvider(agents, settings.default_provider);
  const modes = provider?.supported_permission_modes?.length
    ? provider.supported_permission_modes
    : (Object.keys(PERMISSION_LABELS) as Settings["default_permission_mode"][]);
  const ask = settings.ask_deadlines ?? ASK_DEADLINE_DEFAULTS;
  return (
    <>
      <Section title="New threads" first footer="Threads you already started keep their own choices.">
        <ListRow
          title="Agent"
          leading={<ProviderMark kind={provider?.kind ?? settings.default_provider} size={20} />}
          value={provider?.display_name ?? providerDisplayName(settings.default_provider) ?? settings.default_provider}
          valueMenu={agents
            .filter((p) => p.available || p.kind === provider?.kind)
            .map((p) => ({
              title: p.display_name,
              checked: p.kind === provider?.kind,
              onPress: () => set({ default_provider: p.kind }),
            }))}
        />
        <ListRow
          title="Permissions"
          leading="lock.shield"
          value={permissionLabel(settings.default_permission_mode)}
          valueMenu={modes.map((mode) => ({
            title: permissionLabel(mode),
            checked: mode === settings.default_permission_mode,
            onPress: () => set({ default_permission_mode: mode }),
          }))}
        />
        <ToggleRow
          title="Use a worktree"
          subtitle="Give each new thread its own checkout."
          value={settings.worktrees_default}
          onChange={(value) => set({ worktrees_default: value })}
        />
        <ToggleRow
          title="Name threads automatically"
          subtitle="An agent titles new conversations."
          value={settings.generate_titles}
          onChange={(value) => set({ generate_titles: value })}
        />
      </Section>
      <Section
        title="Worktrees"
        footer="Removes clean, merged worktrees after you archive a thread. Branches and conversations stay; continuing a thread restores its folder."
      >
        <ToggleRow
          title="Fetch the base branch"
          subtitle="New worktrees start from the newest remote commit when the local base branch is only behind it. A slow or unreachable remote never blocks a chat."
          value={settings.fetch_base_branch ?? true}
          onChange={(value) => set({ fetch_base_branch: value })}
        />
        <ToggleRow
          title="Remove eligible archived worktrees"
          value={settings.automatic_worktree_cleanup ?? false}
          onChange={(value) => set({ automatic_worktree_cleanup: value })}
        />
      </Section>
      {/* A computer older than 0.25 has no Settled group and leaves the setting out. */}
      {settings.older_after !== undefined ? (
        <Section title="Threads">
          <ListRow
            title="Auto-settle inactive threads"
            value={OLDER_AFTER_CHOICES.find((choice) => choice.value === olderAfter(settings))?.label}
            valueMenu={OLDER_AFTER_CHOICES.map((choice) => ({
              title: choice.label,
              checked: choice.value === olderAfter(settings),
              onPress: () => set({ older_after: choice.value }),
            }))}
          />
          {settings.archive_settled_after !== undefined ? (
            <ListRow
              title="Archive settled threads"
              subtitle="Snoozed, failed and schedule threads stay settled."
              value={ARCHIVE_SETTLED_AFTER_CHOICES.find((choice) => choice.value === archiveSettledAfter(settings))?.label}
              valueMenu={ARCHIVE_SETTLED_AFTER_CHOICES.map((choice) => ({
                title: choice.label,
                checked: choice.value === archiveSettledAfter(settings),
                onPress: () => set({ archive_settled_after: choice.value }),
              }))}
            />
          ) : null}
        </Section>
      ) : null}
      <Section
        title="Agents"
        footer="Adds a short guide to new agent sessions: how to show images, link notes and tasks, and reach other threads."
      >
        <ToggleRow
          title="Tell agents about Koko"
          value={settings.tell_agents_about_koko}
          onChange={(value) => set({ tell_agents_about_koko: value })}
        />
        <ListRow
          title="Stop silent agents"
          subtitle={acpIdleLimitHint(acpIdleLimit(settings))}
          value={ACP_IDLE_LIMIT_CHOICES.find((choice) => choice.value === acpIdleLimit(settings))?.label}
          valueMenu={ACP_IDLE_LIMIT_CHOICES.map((choice) => ({
            title: choice.label,
            checked: choice.value === acpIdleLimit(settings),
            onPress: () => set({ acp_idle_limit: choice.value }),
          }))}
        />
      </Section>
      <Section
        title="Questions"
        footer={
          ask.enabled
            ? "An agent may set a default answer and a wait. When the wait ends, Koko picks the default. Shorter requests keep their own time."
            : "Agents wait for your answer, however long it takes."
        }
      >
        <ToggleRow
          title="Let agents answer for you after a deadline"
          value={ask.enabled}
          onChange={(value) => set({ ask_deadlines: { ...ask, enabled: value } })}
        />
        {ask.enabled ? (
          <ListRow
            title="Longest wait"
            value={askDeadlineOptions(ask.max_seconds).find((o) => o.value === String(ask.max_seconds))?.label}
            valueMenu={askDeadlineOptions(ask.max_seconds).map((option) => ({
              title: option.label,
              checked: option.value === String(ask.max_seconds),
              onPress: () => set({ ask_deadlines: { ...ask, max_seconds: Number(option.value) } }),
            }))}
          />
        ) : null}
      </Section>
      <Section title="Reading" footer="On this phone only. A place you scrolled to still wins, and short replies open at the end.">
        <ToggleRow
          title="Open at your last message"
          subtitle="A long reply reads from its start."
          value={openAtLast}
          onChange={setOpenAtLastMessage}
        />
      </Section>
      <Section title="Notifications" footer="Notifications on this phone aren't available yet.">
        <ToggleRow
          title="Notify on the computer"
          subtitle="When work finishes or needs you."
          value={settings.notifications}
          onChange={(value) => set({ notifications: value })}
        />
      </Section>
    </>
  );
}

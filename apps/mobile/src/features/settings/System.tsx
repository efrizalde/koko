// Background & updates: what the computer keeps running after work finishes,
// and Koko's own updates there.
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { BackgroundSettings, DaemonActivity, DaemonUpdate } from "../../state/protocol";
import { count } from "../../state/format";
import { errorText } from "../../state/runtime";
import { canAdminMachine } from "../../state/machineActions";
import { settingsRpc, useSettingsChoice } from "../../state/machineChoice";
import { saveSettings, useSettings } from "../../state/settings";
import { ListRow } from "../../ui/List";
import { Button, ErrorBanner } from "../../ui/primitives";
import { space } from "../../ui/theme";
import { Section, ToggleRow, WithSettings } from "./common";
import { daemonUpdateLabel } from "./labels";

export function SystemSettings() {
  return (
    <WithSettings>
      <SystemBody />
    </WithSettings>
  );
}

type LimitKey = Exclude<keyof BackgroundSettings, "save_power_on_battery" | "keep_awake_while_working" | "prewarm_first_turn">;
/** Each limit's choices; 0 turns it off. The current value joins the list when it isn't one of them. */
const LIMITS: { key: LimitKey; title: string; choices: number[]; unit: "minutes" | "sessions" }[] = [
  { key: "session_idle_minutes", title: "Release idle agents after", choices: [0, 5, 10, 15, 30, 60, 120], unit: "minutes" },
  { key: "max_idle_sessions", title: "Idle agents kept", choices: [0, 1, 2, 3, 5, 8, 12], unit: "sessions" },
  { key: "terminal_idle_minutes", title: "Close idle terminals after", choices: [0, 15, 30, 60, 120, 240], unit: "minutes" },
  { key: "daemon_idle_exit_minutes", title: "Stop Koko when idle after", choices: [0, 15, 30, 60, 120, 240, 480], unit: "minutes" },
];

export function limitValueLabel(value: number, unit: "minutes" | "sessions") {
  if (value === 0) return unit === "minutes" ? "Never" : "No limit";
  if (unit === "sessions") return String(value);
  if (value < 60 || value % 60) return count(value, "minute");
  return count(value / 60, "hour");
}

function SystemBody() {
  // The machine Settings shows (`machineChoice.ts`).
  const machine = useSettingsChoice()?.machineId;
  const { settings: current } = useSettings();
  const settings = current!;
  const [activity, setActivity] = useState<DaemonActivity>();
  const [update, setUpdate] = useState<DaemonUpdate>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    Promise.all([settingsRpc("daemon.activity", {}), settingsRpc("daemon_update.status", {})])
      .then(([a, u]) => {
        if (!live) return;
        setActivity(a);
        setUpdate(u);
      })
      .catch((e) => live && setError(errorText(e, "load this computer's status")));
    return () => {
      live = false;
    };
  }, [machine]);
  const canAdmin = canAdminMachine(machine);
  const daemonAction = () => {
    setBusy(true);
    setError("");
    settingsRpc(update?.status === "available" && canAdmin ? "daemon_update.run" : "daemon_update.check", {})
      .then(setUpdate)
      .catch((e) => setError(errorText(e, "update Koko")))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <ErrorBanner error={error} />
      <Section
        title="Running now"
        first
        footer={activity ? [count(activity.live_sessions, "agent session"), count(activity.terminals, "terminal"), count(activity.running_threads, "running thread")].join(" · ") : null}
      >
        <ToggleRow
          title="Save power on battery"
          subtitle="Release idle agents sooner and pause automatic updates."
          value={settings.background.save_power_on_battery}
          onChange={(value) =>
            void saveSettings({ ...settings, background: { ...settings.background, save_power_on_battery: value } })
          }
        />
        <ToggleRow
          title="Keep awake while working"
          subtitle={
            activity?.keep_awake === "held"
              ? "Holding the computer awake now. Uses more battery."
              : activity?.keep_awake === "unsupported"
                ? "Not available on this computer."
                : "Stops the computer sleeping while agents run. Uses more battery."
          }
          value={settings.background.keep_awake_while_working}
          onChange={(value) =>
            void saveSettings({ ...settings, background: { ...settings.background, keep_awake_while_working: value } })
          }
        />
      </Section>
      <BackgroundLimits />
      <Section title="Koko on the computer" footer={update?.message || null}>
        <ListRow title="Version" value={update?.current_version ?? "…"} />
        {update ? (
          <ListRow
            title="Status"
            value={update.status === "available" && update.latest_version ? `${update.latest_version} available` : daemonUpdateLabel(update.status)}
          />
        ) : null}
        <ToggleRow
          title="Update Koko automatically"
          subtitle="Installs when nothing is running."
          value={settings.auto_update_daemon}
          onChange={(value) => void saveSettings({ ...settings, auto_update_daemon: value })}
        />
      </Section>
      {update && update.status !== "unsupported" && (update.status !== "available" || canAdmin) ? (
        <View style={{ marginTop: space.lg }}>
          <Button
            icon="square.and.arrow.down"
            busy={busy || ["checking", "updating", "restarting"].includes(update.status)}
            onPress={daemonAction}
          >
            {update.status === "available" && canAdmin ? "Update Koko" : "Check for an update"}
          </Button>
        </View>
      ) : null}
    </>
  );
}

function BackgroundLimits() {
  const { settings: current } = useSettings();
  const settings = current!;
  return (
    <Section title="When work finishes" footer="Shorter limits free memory and battery sooner; agents start again when you send a message.">
      {LIMITS.map(({ key, title, choices, unit }) => {
        const value = settings.background[key];
        const list = choices.includes(value) ? choices : [...choices, value].sort((a, b) => a - b);
        return (
          <ListRow
            key={key}
            title={title}
            value={limitValueLabel(value, unit)}
            valueMenu={list.map((choice) => ({
              title: limitValueLabel(choice, unit),
              checked: choice === value,
              onPress: () => void saveSettings({ ...settings, background: { ...settings.background, [key]: choice } }),
            }))}
          />
        );
      })}
    </Section>
  );
}

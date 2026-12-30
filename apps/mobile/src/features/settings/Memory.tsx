// Memory: the project memory experiment, and what each project's agents learned. A Pal's own memory is on the Pal's page.
import { router } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { subscribeMemoryChanges } from "../../state/pals";
import type { MemoryScopeInfo } from "../../state/protocol";
import { settingsClient } from "../../state/machineChoice";
import { count } from "../../state/format";
import { currentClient, errorText, useApp } from "../../state/runtime";
import { saveSettings, useSettings } from "../../state/settings";
import { Alert } from "../../ui/Alert";
import { ListRow } from "../../ui/List";
import { Empty, ErrorBanner } from "../../ui/primitives";
import { Section, ToggleRow, WithSettings } from "./common";

export function MemorySettingsPage() {
  return (
    <WithSettings>
      <MemoryBody />
    </WithSettings>
  );
}

function MemoryBody() {
  const app = useApp();
  const { settings: current } = useSettings();
  const settings = current!;
  const enabled = settings.project_memory?.enabled ?? false;
  const [projects, setProjects] = useState<MemoryScopeInfo[] | null>(null);
  const [error, setError] = useState("");
  // The machine Settings shows (`machineChoice.ts`). Its entries open only while the phone is at that machine.
  const client = settingsClient() ?? currentClient();
  const here = client === currentClient();
  const load = useCallback(async () => {
    if (!client) return;
    try {
      const { scopes } = await client.call("memory.scopes", {});
      setProjects((scopes ?? []).filter((info) => info.scope.kind === "project"));
      setError("");
    } catch (e) {
      setError(errorText(e, "load the memories"));
    }
  }, [client]);
  useEffect(() => {
    void load();
    return subscribeMemoryChanges((change) => {
      if (change.scope?.kind === "project") void load();
    });
  }, [load, app.activeId, enabled]);
  // An older Koko on the computer has no project memory.
  if (!settings.project_memory) return <Empty variant="inline" title="Update Koko on this computer to try project memory." />;
  const open = (info: MemoryScopeInfo) => {
    if (info.scope.kind !== "project") return;
    router.push({ pathname: "/pal-memory", params: { projectId: info.scope.project_id, name: info.label } });
  };
  const deleteAll = (info: MemoryScopeInfo) =>
    Alert.alert(
      `Delete everything saved for “${info.label}”?`,
      `Every agent in this project forgets ${info.entries === 1 ? "its 1 memory" : `all ${count(info.entries, "memory", "memories")}`}. This can't be undone.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete all",
          style: "destructive",
          onPress: () => void client?.call("memory.clear", { scope: info.scope, confirm: true }).then(load, (e: unknown) => setError(errorText(e, "delete the memories"))),
        },
      ],
    );
  return (
    <>
      <ErrorBanner error={error} onRetry={() => void load()} />
      <Section
        first
        title="Project memory"
        badge="Experimental"
        footer="Koko saves the rules you give, decisions, fixes and finished work from your chats, and starts every new session in the same project with them, whichever agent runs it. It can still miss or misread things. Memories are kept on this computer."
      >
        <ToggleRow title="Remember what agents learn" value={enabled} onChange={(value) => void saveSettings({ ...settings, project_memory: { enabled: value } })} />
      </Section>
      {projects && (enabled || projects.length > 0) ? (
        <Section title="Projects" footer={!here ? "Switch to this computer to read them." : !enabled && projects.length ? "Project memory is off, so agents don't read these." : null}>
          {projects.length ? (
            projects.map((info) => (
              <ListRow
                key={info.scope.kind === "project" ? info.scope.project_id : info.label}
                title={info.label}
                value={count(info.entries, "memory", "memories")}
                chevron={here}
                onPress={here ? () => open(info) : undefined}
                menu={[{ title: "Delete all", icon: "trash", destructive: true, onPress: () => deleteAll(info) }]}
                swipe={{ trailing: [{ title: "Delete all", icon: "trash", tone: "negative", onPress: () => deleteAll(info) }] }}
              />
            ))
          ) : (
            <Empty variant="inline" title="Nothing saved yet." />
          )}
        </Section>
      ) : null}
    </>
  );
}

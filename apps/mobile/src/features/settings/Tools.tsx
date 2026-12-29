// Your MCP servers (#442, first slice): the custom servers set up on the
// machine Settings shows, listed on the phone with an on or off switch and a
// connection check. Adding, editing, deleting, and entering secrets stay on
// that machine for now, so the phone never holds or shows a credential.
// Turning a server off here is the fix the phone most needs: a broken or
// unwanted server stops reaching agents without a trip to the computer.
import { useEffect, useState } from "react";
import type { McpGatewayServerView, McpGatewayView } from "../../../../../packages/koko-client/src/types";
import { settingsRpc, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { errorText } from "../../state/runtime";
import { ListRow } from "../../ui/List";
import { ErrorBanner } from "../../ui/primitives";
import { Toggle } from "../../ui/Toggle";
import { useTheme } from "../../ui/theme";
import { Section, ToggleRow } from "./common";
import { mcpCanCheck, mcpServerOrder, mcpStatusLine, mcpTransportLabel } from "./toolsModel";

export function ToolsSettings() {
  const choice = useSettingsChoice();
  const online = useSettingsLive();
  const { colors } = useTheme();
  const [view, setView] = useState<McpGatewayView | null>(null);
  const [loading, setLoading] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [reload, setReload] = useState(0);
  const machineName = choice?.name ?? "your computer";

  useEffect(() => {
    if (!online) return;
    let live = true;
    setLoading(true);
    settingsRpc("mcp_gateway.get", {})
      .then((next) => live && (setView(next), setUnsupported(false), setError("")))
      .catch((e) => {
        if (!live) return;
        // An older machine has no gateway to read. Say so plainly, not as a failure.
        if (/-32601|unknown method|method not found/i.test(e instanceof Error ? e.message : String(e))) {
          setView(null);
          setUnsupported(true);
        } else setError(errorText(e, "read the MCP servers"));
      })
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [online, choice?.machineId, reload]);

  const run = async (key: string, context: string, call: () => Promise<void>) => {
    setBusy(key);
    setError("");
    try {
      await call();
    } catch (e) {
      setError(errorText(e, context));
      setReload((n) => n + 1);
    } finally {
      setBusy("");
    }
  };
  const setGateway = (enabled: boolean) =>
    void run("gateway", enabled ? "turn MCP servers on" : "turn MCP servers off", async () =>
      setView(await settingsRpc("mcp_gateway.set_enabled", { enabled })),
    );
  const toggleServer = (entry: McpGatewayServerView, enabled: boolean) =>
    void run(entry.server.name, `turn ${entry.server.name} ${enabled ? "on" : "off"}`, async () =>
      // The view carries secret names only, never values, and a save keeps the
      // stored secret. Desktop Tools toggles a server the same way.
      setView(await settingsRpc("mcp_gateway.save_server", { server: { ...entry.server, enabled } })),
    );
  const check = (entry: McpGatewayServerView) =>
    void run(entry.server.name, `check ${entry.server.name}`, async () => {
      const landed = await settingsRpc("mcp_gateway.check", { name: entry.server.name });
      setView((current) =>
        current
          ? { ...current, servers: current.servers.map((s) => (s.server.name === landed.server.name ? landed : s)) }
          : current,
      );
    });

  if (unsupported)
    return (
      <Section title="Your MCP servers" footer={`Update ${machineName} to see its MCP servers here.`}>
        <ListRow title="Not available on this machine yet" leading="server.rack" />
      </Section>
    );
  const servers = view ? mcpServerOrder(view.servers) : [];
  return (
    <>
      <ErrorBanner error={error} onRetry={() => setReload((n) => n + 1)} />
      <Section
        title="Your MCP servers"
        footer={`Servers set up on ${machineName}. Add or edit them there. Secrets stay on that machine and are never shown here.`}
      >
        <ToggleRow
          title="Offer these servers to agents"
          subtitle="Agents get their tools through Koko. Changes apply from each thread's next turn."
          value={view?.enabled ?? false}
          disabled={!view || !online || busy !== ""}
          leading="server.rack"
          onChange={setGateway}
        />
        {!view ? (
          <ListRow title={!online ? "Reconnect to see the servers" : loading ? "Reading the servers…" : "Servers not read yet"} leading="server.rack" />
        ) : servers.length === 0 ? (
          <ListRow title="No servers yet" subtitle={`Add one on ${machineName}, then it shows here.`} leading="server.rack" />
        ) : (
          servers.map((entry) => {
            const name = entry.server.name;
            const on = entry.server.enabled !== false;
            return (
              <ListRow
                key={name}
                title={name}
                subtitle={`${mcpStatusLine(entry, view.enabled, machineName)} · ${mcpTransportLabel(entry.server)}`}
                subtitleLines={3}
                leading="server.rack"
                label={`${name}, ${on ? "on" : "off"}. ${mcpStatusLine(entry, view.enabled, machineName)}`}
                menu={
                  mcpCanCheck(entry, view.enabled)
                    ? [{ title: "Check connection", icon: "arrow.clockwise" as const, disabled: !online || busy !== "", onPress: () => check(entry) }]
                    : undefined
                }
                trailing={
                  <Toggle
                    accessibilityLabel={name}
                    value={on}
                    disabled={!online || busy !== ""}
                    onValueChange={(enabled) => toggleServer(entry, enabled)}
                    trackColor={{ true: colors.accent }}
                  />
                }
              />
            );
          })
        )}
      </Section>
    </>
  );
}

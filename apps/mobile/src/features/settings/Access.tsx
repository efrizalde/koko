// Access: which computer this phone reaches and how. A phone paired with a code
// has no access scopes, so paired devices and Tailscale stay on the computer;
// a full-access token keeps those controls here.
import { useEffect, useState } from "react";
import type { TokenInfo } from "../../state/protocol";
import { activeEnvironment, currentClient, errorText } from "../../state/runtime";
import { settingsClient, settingsRpc, useSettingsChoice } from "../../state/machineChoice";
import { loadSettings, useSettings } from "../../state/settings";
import { confirm } from "../../ui/Alert";
import { ListRow } from "../../ui/List";
import { Empty, ErrorBanner } from "../../ui/primitives";
import { Section, ToggleRow, WithSettings } from "./common";
import { connectionRoute, deviceAccess, shortAddress } from "./labels";

export function AccessSettings() {
  return (
    <WithSettings>
      <AccessBody />
    </WithSettings>
  );
}

function AccessBody() {
  const environment = activeEnvironment();
  const info = currentClient()?.info;
  // Devices and Tailscale of the machine Settings shows (`machineChoice.ts`).
  const machine = useSettingsChoice()?.machineId;
  // One writes value for the status line, the switch and the device rows.
  const access = deviceAccess((settingsClient() ?? currentClient())?.info?.scopes);
  return (
    <>
      <Section
        title="This phone"
        first
        footer={access.writes ? null : "Manage paired devices and Tailscale access on your computer."}
      >
        <ListRow title="Computer" value={environment?.name ?? info?.hostname ?? "Not connected"} />
        {environment ? <ListRow title="Connected over" value={connectionRoute(environment.url)} /> : null}
        {environment ? <ListRow title="Address" value={shortAddress(environment.url)} /> : null}
        {info ? <ListRow title="Koko" value={info.version} /> : null}
      </Section>
      {access.read ? <ManageAccess key={machine ?? environment?.id} writes={access.writes} /> : null}
    </>
  );
}

function ManageAccess({ writes }: { writes: boolean }) {
  const { settings } = useSettings();
  const [tokens, setTokens] = useState<TokenInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    settingsRpc("access.tokens.list", {})
      .then((r) => live && setTokens(r.tokens.filter((t) => t.label !== "bootstrap")))
      .catch((e) => live && setError(errorText(e, "load the access tokens")));
    return () => {
      live = false;
    };
  }, []);
  const act = (method: "access.tokens.revoke" | "access.tokens.restore" | "access.tokens.delete", token: TokenInfo, verb: string) =>
    settingsRpc(method, { token_id: token.id })
      .then(() =>
        setTokens((list) =>
          method === "access.tokens.delete"
            ? (list?.filter((t) => t.id !== token.id) ?? null)
            : (list?.map((t) => (t.id === token.id ? { ...t, revoked: method === "access.tokens.revoke" } : t)) ?? null),
        ),
      )
      .catch((e) => setError(errorText(e, verb)));
  const revoke = (token: TokenInfo) =>
    confirm({
      title: `Revoke “${token.label}”?`,
      message: "This device loses access until it pairs again.",
      confirm: "Revoke access",
      onConfirm: () => void act("access.tokens.revoke", token, "revoke that access"),
    });
  const restore = (token: TokenInfo) => void act("access.tokens.restore", token, "restore that access");
  const remove = (token: TokenInfo) =>
    confirm({
      title: `Delete “${token.label}”?`,
      message: "This revoked device is removed from the list for good.",
      confirm: "Delete device",
      onConfirm: () => void act("access.tokens.delete", token, "delete that device"),
    });
  return (
    <>
      <ErrorBanner error={error} />
      <Section title="Network" footer="Paired devices on your private Tailscale network can reach this computer.">
        <ToggleRow
          title="Connect over Tailscale"
          value={settings?.access.tailscale ?? false}
          disabled={busy || !writes}
          onChange={(value) => {
            setBusy(true);
            settingsRpc("access.exposure.set", { tailscale: value })
              .then(() => loadSettings())
              .catch((e) => setError(errorText(e, "change who can reach this computer")))
              .finally(() => setBusy(false));
          }}
        />
      </Section>
      <Section
        title="Paired devices"
        footer={
          !writes
            ? "This connection can see paired devices but cannot change access."
            : tokens?.length
              ? "Swipe or touch and hold a device to revoke, restore or delete it."
              : null
        }
      >
        {tokens === null ? null : tokens.length === 0 ? (
          <Empty variant="inline" title="No paired devices." />
        ) : (
          tokens.map((token) => (
            <ListRow
              key={token.id}
              title={token.label}
              subtitle={`${token.revoked ? "Revoked · " : ""}${token.last_used_at ? `Last used ${new Date(token.last_used_at).toLocaleDateString()}` : "Not used yet"}`}
              leading="lock.shield"
              menu={
                !writes
                  ? undefined
                  : token.revoked
                    ? [
                        { title: "Restore access", icon: "arrow.uturn.backward", onPress: () => restore(token) },
                        { title: "Delete device", icon: "trash", destructive: true, onPress: () => remove(token) },
                      ]
                    : [{ title: "Revoke access", icon: "trash", destructive: true, onPress: () => revoke(token) }]
              }
              swipe={
                !writes
                  ? undefined
                  : {
                      trailing: token.revoked
                        ? [
                            { title: "Restore", icon: "arrow.uturn.backward", tone: "accent" as const, onPress: () => restore(token) },
                            { title: "Delete", icon: "trash", tone: "negative" as const, onPress: () => remove(token) },
                          ]
                        : [{ title: "Revoke", icon: "trash", tone: "negative" as const, onPress: () => revoke(token) }],
                    }
              }
            />
          ))
        )}
      </Section>
    </>
  );
}

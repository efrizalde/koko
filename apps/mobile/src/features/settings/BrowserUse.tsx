// Browser use: whether agents may use a browser on the computer, the browser itself, and the sites
// they may or may not open.
import { useEffect, useState } from "react";
import { siteEntry } from "../../../../../packages/koko-client/src/browserTools";
import type { BrowserStatus, BrowserUseSettings } from "../../state/protocol";
import { settingsClient } from "../../state/machineChoice";
import { currentClient, errorText, useApp } from "../../state/runtime";
import { saveSettings, useSettings } from "../../state/settings";
import { ListRow } from "../../ui/List";
import { Button, Empty, ErrorBanner, Field } from "../../ui/primitives";
import { View } from "react-native";
import { space } from "../../ui/theme";
import { Section, ToggleRow, WithSettings } from "./common";

export function BrowserUseSettingsPage() {
  return (
    <WithSettings>
      <BrowserUseBody />
    </WithSettings>
  );
}

const INSTALL: Record<BrowserStatus["install"], string> = {
  unsupported: "Not available",
  missing: "Not downloaded",
  installing: "Downloading…",
  installed: "Installed",
  failed: "Download failed",
};

function BrowserUseBody() {
  const app = useApp();
  const { settings: current } = useSettings();
  const settings = current!;
  const browser: BrowserUseSettings = settings.browser_use ?? { enabled: false };
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [error, setError] = useState("");
  const [round, setRound] = useState(0);
  // The machine Settings shows (`machineChoice.ts`).
  const client = settingsClient() ?? currentClient();
  useEffect(() => {
    if (!client) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      try {
        const next = await client.call("browser.status", {});
        if (!live) return;
        setStatus(next);
        setError("");
        if (next.install === "installing") timer = setTimeout(() => void look(), 1500);
      } catch (e) {
        if (live) setError(errorText(e, "check the browser"));
      }
    };
    void look();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, app.activeId, browser.enabled, round]);
  // An older Koko on the computer has no browser to turn on.
  if (!settings.browser_use) return <Empty variant="inline" title="Update Koko on this computer to let agents use a browser." />;
  const update = (patch: Partial<BrowserUseSettings>) => void saveSettings({ ...settings, browser_use: { ...browser, ...patch } });
  const unsupported = status?.install === "unsupported";
  const install = async () => {
    try {
      setStatus(await client!.call("browser.setup", { action: "install" }));
      setRound((n) => n + 1);
    } catch (e) {
      setError(errorText(e, "download the browser"));
    }
  };
  return (
    <>
      <ErrorBanner error={error} onRetry={() => setRound((n) => n + 1)} />
      <Section
        first
        footer={
          unsupported
            ? "Google makes no Chrome for this kind of computer, so agents can't use a browser there."
            : "Agents can open web pages, read them, and click and type in them. Each chat gets its own private browser, which you can watch, take over or stop."
        }
      >
        <ToggleRow title="Let agents use a browser" value={browser.enabled && !unsupported} disabled={unsupported} onChange={(value) => update({ enabled: value })} />
        {status ? (
          <ListRow
            title="Browser"
            value={status.install === "installing" && status.progress != null ? `Downloading, ${status.progress}%` : INSTALL[status.install]}
            subtitle={status.install === "failed" ? (status.error ?? undefined) : undefined}
          />
        ) : null}
        {status?.install === "failed" || (status?.install === "missing" && browser.enabled) ? (
          <ListRow title={status.install === "failed" ? "Try again" : "Download"} onPress={() => void install()} />
        ) : null}
      </Section>
      {browser.enabled ? (
        <>
          <Section
            title="When agents ask first"
            footer="This follows each chat's permission mode. Full access never asks. Approve for me asks before a step that sends, publishes or deletes something. Other modes also ask before the first page of each site. When a page needs a password, you type it into Koko and the agent never sees it. Card numbers and payments are always left to you."
          />
          <Sites
            title="Allowed without asking"
            label="Site to allow"
            none="None yet. Choose “Always allow” when an agent asks to open a site, or add one."
            footer="Steps that send or delete something still ask."
            sites={browser.allowed_sites ?? []}
            save={(sites) => update({ allowed_sites: sites })}
          />
          <Sites
            title="Blocked sites"
            label="Site to block"
            none="No blocked sites."
            footer="No page opens or loads anything from these sites, in any permission mode."
            sites={browser.blocked_sites ?? []}
            save={(sites) => update({ blocked_sites: sites })}
          />
        </>
      ) : null}
    </>
  );
}

/** The sites on one list, and a field that adds to it. */
function Sites({ title, label, none, footer, sites, save }: { title: string; label: string; none: string; footer: string; sites: string[]; save: (sites: string[]) => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const add = () => {
    if (!text.trim()) return;
    const site = siteEntry(text);
    if (!site) return setError("Enter a site, like example.com");
    setText("");
    if (!sites.includes(site)) save([...sites, site].sort());
  };
  const remove = (site: string) => save(sites.filter((item) => item !== site));
  return (
    <>
      <Section title={title} footer={footer}>
        {sites.length === 0 ? (
          <Empty variant="inline" title={none} />
        ) : (
          sites.map((site) => (
            <ListRow
              key={site}
              title={site}
              menu={[{ title: "Remove", icon: "minus.circle", destructive: true, onPress: () => remove(site) }]}
              swipe={{ trailing: [{ title: "Remove", icon: "minus.circle", tone: "negative", full: true, onPress: () => remove(site) }] }}
            />
          ))
        )}
      </Section>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm, marginTop: space.md }}>
        <View style={{ flex: 1 }}>
          <Field
            label={label}
            hideLabel
            placeholder="example.com"
            value={text}
            error={error}
            onChangeText={(value) => {
              setText(value);
              setError("");
            }}
            onSubmitEditing={add}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="done"
          />
        </View>
        <Button disabled={!text.trim()} onPress={add}>
          Add
        </Button>
      </View>
    </>
  );
}

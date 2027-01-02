// Usage: each agent's plan limits (live from the computer), then what turns cost.
import { useEffect, useState } from "react";
import type { ProviderLimits, UsageSummaryResult } from "../../state/protocol";
import { PROVIDER_DISPLAY_NAME, providerDisplayName } from "../../state/protocol";
import { useAccounts, loadAccounts } from "../../state/accounts";
import { count } from "../../state/format";
import { activeEnvironment, currentClient, errorText } from "../../state/runtime";
import { settingsRpc, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { limitCards, loadUsageLimits, useUsageLimits } from "../../state/usage";
import { updateSettings, useSettings } from "../../state/settings";
import { Alert, confirm } from "../../ui/Alert";
import { ListRow, SectionHeader } from "../../ui/List";
import { T, Empty, ErrorBanner, Field } from "../../ui/primitives";
import { ProviderMark } from "../../ui/ProviderMark";
import { Segmented } from "../../ui/Segmented";
import { View } from "react-native";
import { space, radius, useTheme } from "../../ui/theme";
import { Section } from "./common";
import { saveUsagePrice } from "./usagePriceSave";
import { limitLabel, resetsLabel, staleLabel, usageCostFooter, usageTokenLabel, usedPercent } from "./labels";
import { UsageRing } from "./UsageRing";
import { limitPace } from "../../../../../packages/koko-client/src/limitPace";
import { unreadableTurnsLine } from "../../../../../packages/koko-client/src/usageUnreadable";

type Group = "provider" | "model" | "day";

export function UsageSettings() {
  const [tab, setTab] = useState<"limits" | "usage">("limits");
  return (
    <>
      <View style={{ marginBottom: space.md }}>
        <Segmented
          compact
          label="Limit & usage"
          value={tab}
          onChange={setTab}
          options={[
            { value: "limits", label: "Limits" },
            { value: "usage", label: "Usage" },
          ]}
        />
      </View>
      {tab === "usage" ? <Cost /> : <Limits />}
    </>
  );
}

function Limits() {
  const online = useSettingsLive();
  const choice = useSettingsChoice();
  const machine = choice?.machineId;
  // The computer these limits are read on: the one Settings shows, else the one the phone is at.
  const computer = choice?.name ?? activeEnvironment()?.name ?? currentClient()?.info?.hostname;
  const { limits, error, loading } = useUsageLimits();
  const { accounts } = useAccounts();
  useEffect(() => {
    if (!online) return;
    void loadUsageLimits(true);
    void loadAccounts();
  }, [online, machine]);
  const cards = limitCards(limits).filter((card) => card.limits.length);
  const now = Date.now();
  const title = (card: ProviderLimits) => {
    const agent = providerDisplayName(card.provider) ?? card.provider;
    const account =
      accounts.find((a) => a.key && card.account_key && a.key === card.account_key)?.name ??
      (card.instance
        ? accounts.find((a) => a.provider.kind === card.provider && a.provider.instance === card.instance)?.name
        : null) ??
      card.account_key?.split(":").slice(1).join(":");
    return [account ? `${agent} · ${account}` : agent, card.plan].filter(Boolean).join(" · ");
  };
  const footer = (card: ProviderLimits) => {
    const pooled = (card.pooled_from?.length ?? 0) > 1 ? `Pooled · ${card.pooled_from!.join(", ")}` : card.machine_name && (limits?.machines?.length ?? 0) > 1 ? `On ${card.machine_name}` : null;
    const base = limits?.refreshing?.includes(card.provider)
      ? "Updating…"
      : (staleLabel(card.stale, { agent: providerDisplayName(card.provider) ?? card.provider, computer }) ?? (card.updated_at ? `Updated ${new Date(card.updated_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : null));
    return [pooled, base].filter(Boolean).join(" · ") || null;
  };
  const redeem = (card: ProviderLimits) => {
    const window = card.limits[0];
    if (!window) return;
    const windowName = window.name ?? limitLabel(window);
    confirm({
      title: `Use a reset credit for ${title(card)}?`,
      message: `This spends one banked reset credit on the ${limitLabel(window)} window. It cannot be undone.`,
      confirm: "Use reset",
      destructive: false,
      onConfirm: () => {
        void settingsRpc("usage.reset_credit.redeem", { provider: { kind: card.provider, instance: card.instance ?? "default" }, window: windowName, confirm: true })
          .then((result) => {
            Alert.alert("Reset credit", result.message);
            void loadUsageLimits(true);
          })
          .catch((e) => Alert.alert("Reset credit", errorText(e, "use the reset credit")));
      },
    });
  };
  return (
    <>
      <ErrorBanner error={error} onRetry={() => void loadUsageLimits(true)} />
      {error && cards.length === 0 ? null : cards.length === 0 ? (
        <>
          <SectionHeader title="Plan limits" inset />
          <Empty
            variant="inline"
            title={!online ? "Connect your computer to see plan limits." : loading ? "Reading plan limits…" : "No agent has reported plan limits yet."}
          />
        </>
      ) : (
        cards.map((card, index) => (
          <Section key={card.account_key ?? `${card.provider}:${card.instance ?? ""}`} title={title(card)} first={index === 0} footer={footer(card)}>
            {card.reset_credits && card.reset_credits.available > 0 ? (
              <ListRow compact
                title={`${card.reset_credits.available} reset ${card.reset_credits.available === 1 ? "credit" : "credits"}`}
                subtitle="Banked with this account"
                value={card.reset_credits.redeemable ? "Use reset" : undefined}
                onPress={card.reset_credits.redeemable ? () => redeem(card) : undefined}
              />
            ) : null}
            {card.limits.map((limit) => {
              const percent = usedPercent(limit);
              const pace = limitPace(limit, now);
              const subtitle = resetsLabel(limit.resets_at, now, limit.resets_text);
              return (
                <ListRow compact
                  key={limit.name + limit.window_minutes}
                  title={limitLabel(limit)}
                  subtitle={subtitle || undefined}
                  leading={<UsageRing percent={percent} evenLeft={pace?.evenLeft} mode="used" />}
                  meta={percent === null ? "—" : `${percent}% used`}
                  label={[`${limitLabel(limit)}, ${percent === null ? "unknown" : `${percent}% used`}`, subtitle].filter(Boolean).join(", ")}
                />
              );
            })}
          </Section>
        ))
      )}
      {(limits?.machines?.length ?? 0) > 1 ? (
        <Section title="Machines" footer="An away machine contributes its last reading, named stale, never counted as zero.">
          {limits!.machines!.map((machine) => (
            <ListRow compact
              key={machine.machine_id}
              title={machine.name}
              meta={machine.stale ? "Stale" : "Live"}
              dimmed={machine.stale}
            />
          ))}
        </Section>
      ) : null}
      {(limits?.quota_sources?.length ?? 0) > 0 ? (
        <Section title="Quota sources" footer="Managed on the desktop app.">
          {limits!.quota_sources!.map((source) => (
            <ListRow compact
              key={source.id}
              title={source.name}
              subtitle={source.ok ? "Reading windows" : source.error ?? "Could not read this source."}
              meta={source.ok ? "OK" : "Error"}
              destructive={!source.ok}
            />
          ))}
        </Section>
      ) : null}
    </>
  );
}

function Cost() {
  const { colors } = useTheme();
  const online = useSettingsLive();
  const machine = useSettingsChoice()?.machineId;
  const [group, setGroup] = useState<Group>("provider");
  const [usage, setUsage] = useState<UsageSummaryResult>();
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!online) return;
    let live = true;
    setUsage(undefined);
    setError("");
    settingsRpc("usage.summary", { group_by: group, pooled: true, api_equivalent: true })
      .then((value) => {
        if (!live) return;
        setUsage(value);
        setError("");
      })
      .catch((e) => live && setError(errorText(e, "load usage")));
    return () => {
      live = false;
    };
  }, [online, machine, group, reload]);
  if (!online) return <Empty variant="inline" title="Connect your computer to see usage." />;
  const rowTitle = (key: string) =>
    group === "provider" ? (providerDisplayName(key as keyof typeof PROVIDER_DISPLAY_NAME) ?? key) : key;
  return (
    <>
      {usage && (
        <View style={{ padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface, gap: space.xs, marginBottom: space.md }}>
          <T variant="footnote" tone="secondary">{usage.total.cost_estimated ? "Estimated cost" : "Total cost"}</T>
          <T variant="title" style={{ fontVariant: ["tabular-nums"] }}>
            {usage.total.unpriced && usage.total.cost_usd === 0 && !usage.total.cost_estimated ? "—" : "$" + usage.total.cost_usd.toFixed(2)}
          </T>
          <T variant="subhead" tone="secondary">
            {[count(usage.total.turns, "turn"), usageTokenLabel(usage.total), usage.total.partial_turns ? count(usage.total.partial_turns, "partial turn") : null].filter(Boolean).join(" · ")}
          </T>
        </View>
      )}
      <View style={{ marginBottom: space.md }}>
        <Segmented
          compact
          label="Group cost by"
          value={group}
          onChange={setGroup}
          options={[
            { value: "provider", label: "Agent" },
            { value: "model", label: "Model" },
            { value: "day", label: "Day" },
          ]}
        />
      </View>
      {!usage && !error && <Empty variant="inline" title="Loading usage…" />}
      <ErrorBanner error={error} onRetry={() => setReload(n => n + 1)} />
      {usage ? (
        <Section footer={[unreadableTurnsLine(usage.unreadable_turns), usageCostFooter(usage.total)].filter(Boolean).join(" ")}>
          {usage.rows.map((row) => (
            <ListRow compact
              key={row.key}
              title={rowTitle(row.key)}
              leading={group === "provider" && row.key in PROVIDER_DISPLAY_NAME ? <ProviderMark kind={row.key as keyof typeof PROVIDER_DISPLAY_NAME} size={20} /> : undefined}
              subtitle={`${count(row.turns, "turn")} · ${usageTokenLabel(row)}${row.partial_turns ? ` · ${count(row.partial_turns, "partial turn")}` : ""}${row.unpriced ? " · no price yet" : ""}`}
              meta={row.unpriced && row.cost_usd === 0 && !row.cost_estimated ? "No price" : `$${row.cost_usd.toFixed(2)}${row.cost_estimated ? " est." : ""}`}
              value={group === "model" && row.unpriced ? "Set price" : undefined}
              onPress={group === "model" && row.unpriced ? () => setEditing(row.key) : undefined}
            />
          ))}
        </Section>
      ) : null}
      {editing ? <PriceEditor model={editing} onDone={() => { setEditing(null); setReload((n) => n + 1); }} /> : null}
    </>
  );
}

/** Set one model's price (USD per million tokens). Cache prices default to the input price, one-hour writes to the cache write price. */
function PriceEditor({ model, onDone }: { model: string; onDone: () => void }) {
  const { settings } = useSettings();
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [cacheRead, setCacheRead] = useState("");
  const [cacheWrite, setCacheWrite] = useState("");
  const [cacheWrite1h, setCacheWrite1h] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const numeric = (value: string) => value.replace(/[^0-9.]/g, "");
  const parse = (value: string) => {
    const parsed = Number(value);
    return value.trim() && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  const save = async () => {
    if (saving) return;
    const inputPrice = parse(input);
    const outputPrice = parse(output);
    if (!settings || inputPrice === null || outputPrice === null) {
      setError("A price needs an input and an output price.");
      return;
    }
    const price = {
      model,
      input_per_million: inputPrice,
      output_per_million: outputPrice,
      ...(parse(cacheRead) !== null ? { cache_read_per_million: parse(cacheRead)! } : {}),
      ...(parse(cacheWrite) !== null ? { cache_write_per_million: parse(cacheWrite)! } : {}),
      ...(parse(cacheWrite1h) !== null ? { cache_write_1h_per_million: parse(cacheWrite1h)! } : {}),
    };
    setSaving(true);
    setError("");
    // The editor closes only on a confirmed save; a refusal keeps the
    // values here and names the failure instead of reading as saved.
    const failure = await saveUsagePrice(
      () =>
        updateSettings((current) => ({
          ...current,
          usage: {
            model_prices: [...(current.usage?.model_prices ?? []).filter((entry) => entry.model !== model), price],
            model_mappings: current.usage?.model_mappings ?? [],
          },
        })),
      onDone,
    );
    setSaving(false);
    if (failure) setError(failure);
  };
  return (
    <Section title={`Price for ${model}`} footer="USD per million tokens. Totals priced this way are API-equivalent estimates.">
      <View style={{ gap: space.sm, paddingHorizontal: space.lg }}>
        <Field label="Input / 1M" value={input} onChangeText={(value) => setInput(numeric(value))} keyboardType="decimal-pad" placeholder="3" />
        <Field label="Output / 1M" value={output} onChangeText={(value) => setOutput(numeric(value))} keyboardType="decimal-pad" placeholder="15" />
        <Field label="Cache read / 1M (optional)" value={cacheRead} onChangeText={(value) => setCacheRead(numeric(value))} keyboardType="decimal-pad" placeholder="Input price" />
        <Field label="Cache write / 1M (optional)" value={cacheWrite} onChangeText={(value) => setCacheWrite(numeric(value))} keyboardType="decimal-pad" placeholder="Input price" />
        <Field label="Cache write 1h / 1M (optional)" value={cacheWrite1h} onChangeText={(value) => setCacheWrite1h(numeric(value))} keyboardType="decimal-pad" placeholder="Cache write" />
        {error ? <ErrorBanner error={error} /> : null}
      </View>
      <ListRow title="Save price" disabled={saving} onPress={() => void save()} />
      <ListRow title="Cancel" disabled={saving} onPress={onDone} />
    </Section>
  );
}

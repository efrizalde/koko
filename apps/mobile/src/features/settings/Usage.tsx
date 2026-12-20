// Usage: each agent's plan limits (live from the computer), then what turns cost.
import { useEffect, useState } from "react";
import type { ProviderLimits, UsageSummaryResult } from "../../state/protocol";
import { PROVIDER_DISPLAY_NAME, providerDisplayName} from "../../state/protocol";
import { useAccounts, loadAccounts } from "../../state/accounts";
import { count } from "../../state/format";
import { activeEnvironment, currentClient, errorText } from "../../state/runtime";
import { settingsRpc, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { limitCards, loadUsageLimits, useUsageLimits } from "../../state/usage";
import { updateSettings, useSettings } from "../../state/settings";
import { Alert, confirm } from "../../ui/Alert";
import { useLimitFillMode } from "../../state/usageFill";
import { ListRow, SectionHeader } from "../../ui/List";
import { Empty, ErrorBanner, Field } from "../../ui/primitives";
import { ProviderMark } from "../../ui/ProviderMark";
import { Segmented } from "../../ui/Segmented";
import { View } from "react-native";
import { space } from "../../ui/theme";
import { Section } from "./common";
import { limitDualLabel, limitLabel, limitScreenReaderText, resetsLabel, staleLabel, usedPercent, type LimitFillMode } from "./labels";
import { UsageRing } from "./UsageRing";
import { limitPace } from "../../../../../packages/koko-client/src/limitPace";
import {
  exhaustedNote,
  FORECAST_VIEW_LABELS,
  forecastProviders,
  headlineLabel,
  headlineNextLabel,
  poolBasisLabel,
  poolLabel,
  poolLevelLabel,
  providerPools,
  unlockLabel,
  useBeforeResetLabel,
  waveLabel,
  type ForecastView,
} from "../../../../../packages/koko-client/src/quotaForecast";

type Group = "provider" | "model" | "day";

export function UsageSettings() {
  const online = useSettingsLive();
  const choice = useSettingsChoice();
  const machine = choice?.machineId;
  // The computer these limits are read on: the one Settings shows, else the one the phone is at.
  const computer = choice?.name ?? activeEnvironment()?.name ?? currentClient()?.info?.hostname;
  const { limits, error, loading } = useUsageLimits();
  const { fillMode, setFillMode } = useLimitFillMode();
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
  // The daemon pools comparable windows across accounts; the per-account cards stay below.
  const forecastTargets = forecastProviders(limits?.forecast);
  const [forecastViews, setForecastViews] = useState<Partial<Record<string, ForecastView>>>({});
  const hint = useBeforeResetLabel(
    limits?.forecast?.use_before_reset,
    (h) => {
      const agent = providerDisplayName(h.provider) ?? h.provider;
      const name =
        accounts.find((a) => a.key && h.account_key && a.key === h.account_key)?.name ??
        accounts.find((a) => a.provider.kind === h.provider && a.provider.instance === h.instance)?.name ??
        h.account_key?.split(":").slice(1).join(":") ??
        h.instance;
      return name ? `${agent} · ${name}` : agent;
    },
    now,
  );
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
      <SectionHeader title="Limit bars" inset first />
      <View style={{ marginBottom: space.md }}>
        <Segmented
          compact
          label="Limit bars fill by"
          value={fillMode}
          onChange={(value: LimitFillMode) => setFillMode(value)}
          options={[
            { value: "used", label: "Used" },
            { value: "remaining", label: "Remaining" },
          ]}
        />
      </View>
      {cards.length === 0 ? (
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
              <ListRow
                title={`${card.reset_credits.available} reset ${card.reset_credits.available === 1 ? "credit" : "credits"}`}
                subtitle="Banked with this account"
                value={card.reset_credits.redeemable ? "Use reset" : undefined}
                onPress={card.reset_credits.redeemable ? () => redeem(card) : undefined}
              />
            ) : null}
            {card.limits.map((limit) => {
              const percent = usedPercent(limit);
              const pace = limitPace(limit, now);
              const subtitle = [resetsLabel(limit.resets_at, now, limit.resets_text), pace?.label].filter(Boolean).join(" · ");
              return (
                <ListRow
                  key={limit.name + limit.window_minutes}
                  title={limitLabel(limit)}
                  subtitle={subtitle || undefined}
                  leading={<UsageRing percent={percent} evenLeft={pace?.evenLeft} mode={fillMode} />}
                  meta={percent === null ? "—" : limitDualLabel(percent)}
                  label={[`${limitLabel(limit)}, ${percent === null ? "unknown" : limitScreenReaderText(percent)}`, pace?.label].filter(Boolean).join(", ")}
                />
              );
            })}
          </Section>
        ))
      )}
      {forecastTargets.length === 0 && hint ? <Section title="Across accounts" footer={hint} /> : null}
      {forecastTargets.map((target, index) => {
        const agent = providerDisplayName(target.provider) ?? target.provider;
        const view = forecastViews[target.provider] ?? "all_models";
        const next = target.headline ? headlineNextLabel(target.headline, now) : null;
        const last = index === forecastTargets.length - 1;
        return (
          <View key={target.provider}>
            <SectionHeader title={`${agent} across accounts`} inset />
            {target.split ? (
              <View style={{ marginBottom: space.md }}>
                <Segmented
                  compact
                  label={`${agent} limits`}
                  value={view}
                  onChange={(value: ForecastView) => setForecastViews((current) => ({ ...current, [target.provider]: value }))}
                  options={(["all_models", "by_model"] as const).map((value) => ({ value, label: FORECAST_VIEW_LABELS[value] }))}
                />
              </View>
            ) : null}
            <Section first footer={last ? (hint ?? "Forecasts assume nothing else is used.") : null}>
              {target.headline ? (
                <ListRow
                  key="headline"
                  title={headlineLabel(target.headline)}
                  subtitle={next ?? undefined}
                  leading={<UsageRing percent={100 - target.headline.remaining_percent} mode={fillMode} />}
                />
              ) : null}
              {providerPools(target, view).map((pool) => (
                <ListRow
                  key={`${pool.provider}:${pool.window_minutes}:${pool.window}`}
                  title={poolLabel(pool)}
                  subtitle={[
                    poolLevelLabel(pool),
                    poolBasisLabel(pool),
                    pool.unlock ? unlockLabel(pool.unlock, pool, now) : null,
                    ...(pool.waves ?? []).slice(0, 3).map((wave) => waveLabel(wave, pool, now)),
                    exhaustedNote(pool),
                  ]
                    .filter(Boolean)
                    .join("\n")}
                  subtitleLines={8}
                  leading={<UsageRing percent={100 - pool.remaining_percent} mode={fillMode} />}
                />
              ))}
            </Section>
          </View>
        );
      })}
      {(limits?.machines?.length ?? 0) > 1 ? (
        <Section title="Machines" footer="An away machine contributes its last reading, named stale, never counted as zero.">
          {limits!.machines!.map((machine) => (
            <ListRow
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
            <ListRow
              key={source.id}
              title={source.name}
              subtitle={source.ok ? "Reading windows" : source.error ?? "Could not read this source."}
              meta={source.ok ? "OK" : "Error"}
              destructive={!source.ok}
            />
          ))}
        </Section>
      ) : null}
      <Cost />
    </>
  );
}

function Cost() {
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
    settingsRpc("usage.summary", { group_by: group, pooled: true })
      .then((value) => {
        if (!live) return;
        setUsage(value);
        setError("");
      })
      .catch((e) => live && setError(errorText(e, "load plan limits")));
    return () => {
      live = false;
    };
  }, [online, machine, group, reload]);
  if (!online) return null;
  const tokens = (row: UsageSummaryResult["total"]) =>
    count(row.usage.input_tokens + row.usage.output_tokens, "token");
  const rowTitle = (key: string) =>
    group === "provider" ? (providerDisplayName(key as keyof typeof PROVIDER_DISPLAY_NAME) ?? key) : key;
  return (
    <>
      <SectionHeader title="Cost" inset />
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
      <ErrorBanner error={error} />
      {usage ? (
        <Section footer={usage.total.unpriced && usage.total.cost_usd === 0 && !usage.total.cost_estimated ? "No price known yet. Tap a model to set one; priced totals are API-equivalent estimates." : usage.total.unpriced ? "Known amount only; some models have no price yet. Tap a model to set one." : usage.total.cost_estimated ? "Includes API-equivalent estimates from your model prices." : "Estimated from each agent's reported tokens."}>
          <ListRow
            title="Total"
            subtitle={`${count(usage.total.turns, "turn")} · ${tokens(usage.total)}${usage.total.partial_turns ? ` · ${count(usage.total.partial_turns, "partial turn")}` : ""}`}
            meta={usage.total.unpriced && usage.total.cost_usd === 0 && !usage.total.cost_estimated ? "—" : `$${usage.total.cost_usd.toFixed(2)}${usage.total.cost_estimated ? " est." : ""}`}
          />
          {usage.rows.map((row) => (
            <ListRow
              key={row.key}
              title={rowTitle(row.key)}
              leading={group === "provider" && row.key in PROVIDER_DISPLAY_NAME ? <ProviderMark kind={row.key as keyof typeof PROVIDER_DISPLAY_NAME} size={20} /> : undefined}
              subtitle={`${count(row.turns, "turn")} · ${tokens(row)}${row.partial_turns ? ` · ${count(row.partial_turns, "partial turn")}` : ""}${row.unpriced ? " · no price yet" : ""}`}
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

/** Set one model's price (USD per million tokens). Cache prices default to the input price. */
function PriceEditor({ model, onDone }: { model: string; onDone: () => void }) {
  const { settings } = useSettings();
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [cacheRead, setCacheRead] = useState("");
  const [cacheWrite, setCacheWrite] = useState("");
  const [error, setError] = useState("");
  const numeric = (value: string) => value.replace(/[^0-9.]/g, "");
  const parse = (value: string) => {
    const parsed = Number(value);
    return value.trim() && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  const save = () => {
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
    };
    updateSettings((current) => ({
      ...current,
      usage: {
        model_prices: [...(current.usage?.model_prices ?? []).filter((entry) => entry.model !== model), price],
        model_mappings: current.usage?.model_mappings ?? [],
      },
    }));
    onDone();
  };
  return (
    <Section title={`Price for ${model}`} footer="USD per million tokens. Totals priced this way are API-equivalent estimates.">
      <View style={{ gap: space.sm, paddingHorizontal: space.lg }}>
        <Field label="Input / 1M" value={input} onChangeText={(value) => setInput(numeric(value))} keyboardType="decimal-pad" placeholder="3" />
        <Field label="Output / 1M" value={output} onChangeText={(value) => setOutput(numeric(value))} keyboardType="decimal-pad" placeholder="15" />
        <Field label="Cache read / 1M (optional)" value={cacheRead} onChangeText={(value) => setCacheRead(numeric(value))} keyboardType="decimal-pad" placeholder="Input price" />
        <Field label="Cache write / 1M (optional)" value={cacheWrite} onChangeText={(value) => setCacheWrite(numeric(value))} keyboardType="decimal-pad" placeholder="Input price" />
        {error ? <ErrorBanner error={error} /> : null}
      </View>
      <ListRow title="Save price" onPress={save} />
      <ListRow title="Cancel" onPress={onDone} />
    </Section>
  );
}

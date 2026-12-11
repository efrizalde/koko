// Usage: each agent's plan limits (live from the computer), then what turns cost.
import { useEffect, useState } from "react";
import type { ProviderLimits, UsageSummaryResult } from "../../state/protocol";
import { PROVIDER_DISPLAY_NAME, providerDisplayName} from "../../state/protocol";
import { useAccounts, loadAccounts } from "../../state/accounts";
import { count } from "../../state/format";
import { activeEnvironment, currentClient, errorText } from "../../state/runtime";
import { settingsRpc, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { limitCards, loadUsageLimits, useUsageLimits } from "../../state/usage";
import { useLimitFillMode } from "../../state/usageFill";
import { ListRow, SectionHeader } from "../../ui/List";
import { Empty, ErrorBanner } from "../../ui/primitives";
import { ProviderMark } from "../../ui/ProviderMark";
import { Segmented } from "../../ui/Segmented";
import { View } from "react-native";
import { space } from "../../ui/theme";
import { Section } from "./common";
import { limitDualLabel, limitLabel, limitScreenReaderText, resetsLabel, staleLabel, usedPercent, type LimitFillMode } from "./labels";
import { UsageRing } from "./UsageRing";
import { limitPace } from "../../../../../packages/koko-client/src/limitPace";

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
    const account = card.instance
      ? accounts.find((a) => a.provider.kind === card.provider && a.provider.instance === card.instance)?.name
      : null;
    return [account ? `${agent} · ${account}` : agent, card.plan].filter(Boolean).join(" · ");
  };
  const footer = (card: ProviderLimits) =>
    limits?.refreshing?.includes(card.provider)
      ? "Updating…"
      : (staleLabel(card.stale, { agent: providerDisplayName(card.provider) ?? card.provider, computer }) ?? (card.updated_at ? `Updated ${new Date(card.updated_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : null));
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
        cards.map((card) => (
          <Section key={`${card.provider}:${card.instance ?? ""}`} title={title(card)} footer={footer(card)}>
            {card.limits.map((limit) => {
              const percent = usedPercent(limit);
              const pace = limitPace(limit, now);
              const subtitle = [resetsLabel(limit.resets_at, now), pace?.label].filter(Boolean).join(" · ");
              return (
                <ListRow
                  key={limit.name + limit.window_minutes}
                  title={limitLabel(limit, card.provider)}
                  subtitle={subtitle || undefined}
                  leading={<UsageRing percent={percent} evenLeft={pace?.evenLeft} mode={fillMode} />}
                  meta={percent === null ? "—" : limitDualLabel(percent)}
                  label={[`${limitLabel(limit, card.provider)}, ${percent === null ? "unknown" : limitScreenReaderText(percent)}`, pace?.label].filter(Boolean).join(", ")}
                />
              );
            })}
          </Section>
        ))
      )}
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
  useEffect(() => {
    if (!online) return;
    let live = true;
    settingsRpc("usage.summary", { group_by: group })
      .then((value) => {
        if (!live) return;
        setUsage(value);
        setError("");
      })
      .catch((e) => live && setError(errorText(e, "load plan limits")));
    return () => {
      live = false;
    };
  }, [online, machine, group]);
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
        <Section footer="Estimated from each agent's reported tokens.">
          <ListRow
            title="Total"
            subtitle={`${count(usage.total.turns, "turn")} · ${tokens(usage.total)}`}
            meta={`$${usage.total.cost_usd.toFixed(2)}`}
          />
          {usage.rows.map((row) => (
            <ListRow
              key={row.key}
              title={rowTitle(row.key)}
              leading={group === "provider" && row.key in PROVIDER_DISPLAY_NAME ? <ProviderMark kind={row.key as keyof typeof PROVIDER_DISPLAY_NAME} size={20} /> : undefined}
              subtitle={`${count(row.turns, "turn")} · ${tokens(row)}`}
              meta={`$${row.cost_usd.toFixed(2)}`}
            />
          ))}
        </Section>
      ) : null}
    </>
  );
}

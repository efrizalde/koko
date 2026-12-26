import { addQuoteToDraft, makeQuoteChip } from "../state/quoteChipsModel";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { sendFollowUp } from "../state/followUp";
import {
  exploreHeartbeat,
  lessOften,
  heartbeatBudget,
  heartbeatCard,
  heartbeatConfig,
  heartbeatConsent,
  heartbeatHour,
  heartbeatPresets,
} from "../../../../packages/koko-client/src/palHeartbeat";
import { usePalForThread, updateHeartbeat } from "../state/pals";
import type { HeartbeatAction, Pal } from "../state/protocol";
import { problemFor } from "../state/runtime";
import { Alert } from "../ui/Alert";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../ui/List";
import { T, Tap } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";

async function change(pal: Pal, action: HeartbeatAction) {
  try {
    await updateHeartbeat(pal, action);
    return true;
  } catch (e) {
    const problem = problemFor(e, "update heartbeat");
    Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
    return false;
  }
}

export function PalHeartbeatSettings({ pal }: { pal: Pal }) {
  const h = pal.heartbeat;
  const config = heartbeatConfig(pal);
  const [idea, setIdea] = useState("");
  const { colors } = useTheme();
  const update = (patch: Partial<typeof config>) => void change(pal, { ...config, ...patch });
  return (
    <>
      <SectionHeader title="Heartbeat" inset />
      <InsetGroup>
        <ListRow
          title="Start conversations"
          value={h?.enabled ? "On" : "Off"}
          onPress={() =>
            h?.enabled
              ? update({ enabled: false })
              : Alert.alert("Enable heartbeat?", heartbeatConsent + " " + heartbeatBudget, [
                  { text: "Cancel", style: "cancel" },
                  { text: "Enable", onPress: () => update({ enabled: true }) },
                ])
          }
        />
        {h?.enabled && (
          <>
            <ListRow
              title="Check interval"
              value={h.interval_minutes + " min"}
              onPress={() =>
                Alert.alert("Check interval", "Quiet checks can wait longer.", [
                  ...heartbeatPresets.map((p) => ({
                    text: p.name + " · " + p.minutes + " min",
                    onPress: () => update({ interval_minutes: p.minutes }),
                  })),
                  { text: "Cancel", style: "cancel" },
                ])
              }
            />
            <ListRow
              title="Quiet from"
              value={heartbeatHour(h.quiet_start)}
              onPress={() => update({ quiet_start: (h.quiet_start + 1) % 24 })}
            />
            <ListRow
              title="Until"
              value={heartbeatHour(h.quiet_end)}
              onPress={() => update({ quiet_end: (h.quiet_end + 1) % 24 })}
            />
            <ListRow
              title="Check now"
              subtitle={h.preview}
              disabled={pal.status !== "active" || !!h.message}
              onPress={() => void change(pal, { action: "run" })}
            />
          </>
        )}
      </InsetGroup>
      {h && (h.enabled || h.intentions.length > 0) && (
        <>
          {h.enabled && (
            <SectionFooter>{`Tap an hour to advance it. Equal hours turn quiet time off. ${h.month_tokens.toLocaleString()} tokens this month. ${heartbeatBudget}`}</SectionFooter>
          )}
          <SectionHeader title="Ideas to revisit" inset />
          <InsetGroup>
            {h.intentions.map((i) => (
              <ListRow
                key={i.id}
                title={i.text}
                titleLines={4}
                value="Forget"
                onPress={() => void change(pal, { action: "forget", id: i.id })}
              />
            ))}
            {h.enabled && (
              <TextInput
                style={{ color: colors.ink, padding: space.lg }}
                placeholderTextColor={colors.muted}
                placeholder="Something to think about"
                accessibilityLabel="New idea"
                value={idea}
                maxLength={240}
                onChangeText={setIdea}
              />
            )}
            {h.enabled && (
              <ListRow
                title="Save idea"
                disabled={!idea.trim()}
                onPress={() =>
                  void change(pal, { action: "remember", text: idea }).then((saved) => {
                    if (saved) setIdea("");
                  })
                }
              />
            )}
          </InsetGroup>
          {h.enabled && h.history.length > 0 && (
            <>
              <SectionHeader title="Recent checks" inset />
              <InsetGroup>
                {h.history.slice(0, 5).map((r) => (
                  <ListRow
                    key={r.at}
                    title={r.outcome}
                    subtitle={new Date(r.at).toLocaleString()}
                    value={r.tokens + " tokens"}
                  />
                ))}
              </InsetGroup>
            </>
          )}
        </>
      )}
    </>
  );
}

export function PalHeartbeatCard({ threadId }: { threadId: string }) {
  const pal = usePalForThread(threadId);
  const m = heartbeatCard(pal, threadId);
  if (!pal || !m) return null;
  return (
    <View style={{ paddingHorizontal: space.lg, gap: space.xs }}>
      <T variant="footnote" tone="secondary">
        {pal.profile.name} · Heartbeat
      </T>
      <T variant="subhead">{m.text}</T>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.lg }}>
        <Tap
          label="Reply"
          onPress={() => {
            const chip = makeQuoteChip(m.text, { threadId, seq: 0, messageId: m.id, turnId: "", role: "assistant" });
            if (chip) addQuoteToDraft(threadId, chip);
          }}
        >
          <T variant="label">Reply</T>
        </Tap>
        <Tap
          label="Explore this"
          onPress={() =>
            Alert.alert("Explore this idea?", "Send a follow-up in this chat.", [
              { text: "Cancel", style: "cancel" },
              {
                text: "Send",
                onPress: async () => {
                  try {
                    await sendFollowUp(threadId, exploreHeartbeat(m.text));
                    await change(pal, { action: "dismiss", id: m.id });
                  } catch (error) {
                    const problem = problemFor(error, "explore this idea");
                    Alert.alert(problem.title, problem.body);
                  }
                },
              },
            ])
          }
        >
          <T variant="label">Explore this</T>
        </Tap>
        <Tap label="Why this?" onPress={() => Alert.alert("Heartbeat", m.reason)}>
          <T variant="label">Why this?</T>
        </Tap>
        <Tap label="Later" onPress={() => void change(pal, { action: "later", id: m.id })}>
          <T variant="label">Later</T>
        </Tap>
        <Tap label="Dismiss" onPress={() => void change(pal, { action: "dismiss", id: m.id })}>
          <T variant="label">Dismiss</T>
        </Tap>
        {heartbeatConfig(pal).interval_minutes < 1440 && (
          <Tap label="Less often" onPress={() => void change(pal, lessOften(pal))}>
            <T variant="label">Less often</T>
          </Tap>
        )}
      </View>
    </View>
  );
}

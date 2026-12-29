// A Pal's panel (#248): its face and introduction on top, then one row per page (Profile, Personality, What you know
// about me, Model, Memory) and its lifecycle (pause or resume, restart, delete). Opened from the Pal's chat header.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { findModel } from "../../../packages/koko-client/src/models";
import { confirmDeletePal, PalAvatar } from "../src/features/Pals";
import { palLifecycle, updatePal, usePal, usePals } from "../src/state/pals";
import type { Pal, PalLifecycleAction } from "../src/state/protocol";
import { problemFor, useApp } from "../src/state/runtime";
import { useSettings } from "../src/state/settings";
import { PalHeartbeatSettings } from "../src/features/Heartbeat";
import { ToggleRow } from "../src/features/settings/common";
import { Alert } from "../src/ui/Alert";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../src/ui/List";
import { Empty, T } from "../src/ui/primitives";
import { showToast } from "../src/ui/Toast";
import { radius, space, useTheme } from "../src/ui/theme";

async function lifecycle(pal: Pal, action: PalLifecycleAction) {
  try {
    await palLifecycle(pal.id, action);
    showToast(action === "pause" ? `${pal.profile.name} paused` : action === "resume" ? `${pal.profile.name} resumed` : `${pal.profile.name} restarted`);
  } catch (e) {
    const problem = problemFor(e, action === "pause" ? "pause the Pal" : action === "resume" ? "resume the Pal" : "restart the Pal");
    Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
  }
}

function confirmRestart(pal: Pal) {
  Alert.alert(`Restart ${pal.profile.name}?`, "Its session starts again with its current personality and memory. The chat stays.", [
    { text: "Cancel", style: "cancel" },
    { text: "Restart", onPress: () => void lifecycle(pal, "restart") },
  ]);
}

export default function PalPanel() {
  const { palId } = useLocalSearchParams<{ palId?: string }>();
  const pal = usePal(palId);
  const { loaded } = usePals();
  const app = useApp();
  const { colors } = useTheme();
  const browserOn = useSettings().settings?.browser_use?.enabled === true;
  const [saving, setSaving] = useState(false);

  if (!pal)
    return (
      <View style={{ flex: 1, backgroundColor: colors.grouped }}>
        <Stack.Screen options={{ title: "Pal" }} />
        {loaded ? <Empty icon="sparkle" title="This Pal is gone" detail="It was deleted or isn't on this computer." /> : null}
      </View>
    );

  const capabilities = pal.profile.capabilities;
  const model = capabilities?.model;
  const provider = model?.provider ? app.providers.find((item) => item.kind === model.provider!.kind) : undefined;
  const modelName = model?.model ? (findModel(provider?.models ?? [], model.model)?.display_name ?? model.model) : "Choose a model";
  const edit = (page: "profile" | "soul" | "user_context") => router.push({ pathname: "/pal-edit", params: { palId: pal.id, page } });
  const paused = pal.status === "paused";
  const setBrowser = async (browser: boolean) => {
    if (!capabilities) return;
    setSaving(true);
    try {
      await updatePal({ pal_id: pal.id, expected_version: pal.version, capabilities: { ...capabilities, browser } });
    } catch (e) {
      const problem = problemFor(e, "change the Pal");
      Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Stack.Screen options={{ title: pal.profile.name, headerStyle: { backgroundColor: colors.grouped } }} />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        style={{ flex: 1, backgroundColor: colors.grouped }}
        contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space["3xl"] }}
      >
        <View style={{ alignItems: "center", gap: space.sm, paddingVertical: space.lg }}>
          <PalAvatar pal={pal} size={72} />
          <T variant="title" style={{ textAlign: "center" }}>
            {pal.profile.name}
          </T>
          {pal.profile.description.trim() ? (
            <T variant="subhead" tone="secondary" style={{ textAlign: "center" }}>
              {pal.profile.description.trim()}
            </T>
          ) : null}
          {paused ? (
            <T variant="footnote" tone="warning">
              Paused
            </T>
          ) : null}
        </View>
        {pal.attention || pal.status === "error" ? (
          <View style={{ padding: space.md, borderRadius: radius.md, backgroundColor: colors.warningSoft, gap: space.xs }}>
            <T variant="label" tone="warning">
              Needs attention
            </T>
            <T variant="footnote" tone="warning">
              {pal.attention?.message || "Its last start failed. Try Restart, or change its model."}
            </T>
          </View>
        ) : null}

        <PalHeartbeatSettings pal={pal} />
        <SectionHeader title="Pal" inset first={!pal.attention && pal.status !== "error"} />
        <InsetGroup>
          <ListRow title="Profile" leading="person.crop.circle" subtitle="Name, introduction and avatar" chevron onPress={() => edit("profile")} />
          <ListRow title="Personality" leading="heart" chevron onPress={() => edit("soul")} />
          <ListRow title="What you know about me" leading="book" chevron onPress={() => edit("user_context")} />
          <ListRow title="Model" leading="cpu" value={modelName} chevron onPress={() => router.push({ pathname: "/pal-model", params: { palId: pal.id } })} />
          <ListRow
            title="Memory"
            leading="brain"
            value={capabilities?.memory === false ? "Off" : undefined}
            chevron
            onPress={() => router.push({ pathname: "/pal-memory", params: { palId: pal.id } })}
          />
        </InsetGroup>

        {capabilities?.browser !== undefined ? (
          <View style={{ marginTop: space.lg }}>
            <InsetGroup>
              <ToggleRow
                title="Browser"
                subtitle={browserOn ? "Can open sites in a private browser you can watch." : "Can open sites in a private browser, once Browser use is on in Settings."}
                leading="macwindow"
                value={capabilities.browser}
                disabled={saving}
                onChange={(browser) => void setBrowser(browser)}
              />
            </InsetGroup>
          </View>
        ) : null}

        <SectionHeader title="Lifecycle" inset />
        <InsetGroup>
          {paused ? (
            <ListRow title="Resume" leading="play.circle" onPress={() => void lifecycle(pal, "resume")} />
          ) : (
            <ListRow title="Pause" leading="pause.circle" onPress={() => void lifecycle(pal, "pause")} />
          )}
          <ListRow title="Restart" leading="arrow.clockwise" onPress={() => confirmRestart(pal)} />
          <ListRow title="Delete" leading="trash" destructive onPress={() => confirmDeletePal(pal, () => router.dismissTo("/pals"))} />
        </InsetGroup>
        <SectionFooter inset>{paused ? "New messages wait until you resume it." : "Pause holds new turns and routines until you resume it."}</SectionFooter>
      </ScrollView>
    </>
  );
}

// The model a Pal runs on (#248): an agent, a model and an effort the person picks. There is no default. Each choice
// saves at once against the Pal's current version; a newer copy saved meanwhile is read back and asked for again.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView } from "react-native";
import { PalModelPicker } from "../src/features/PalModelPicker";
import { refreshPal, updatePal, usePal } from "../src/state/pals";
import { isConflict, modelChosen } from "../src/state/palsModel";
import type { PalCapabilities, PalModel } from "../src/state/protocol";
import { errorText } from "../src/state/runtime";
import { SectionFooter } from "../src/ui/List";
import { ErrorBanner, IconButton, T } from "../src/ui/primitives";
import { space, useTheme } from "../src/ui/theme";

const DEFAULT_CAPABILITIES: PalCapabilities = { memory: true, tasks: true, automations: true, own_skills: true, browser: true, model: {} };

export default function PalModelScreen() {
  const { palId } = useLocalSearchParams<{ palId?: string }>();
  const pal = usePal(palId);
  const { colors } = useTheme();
  const current = pal?.profile.capabilities?.model ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const save = async (model: PalModel, close = true) => {
    if (!pal || busy) return;
    setBusy(true);
    setError("");
    try {
      const capabilities = { ...DEFAULT_CAPABILITIES, ...pal.profile.capabilities, model };
      await updatePal({ pal_id: pal.id, expected_version: pal.version, capabilities });
      if (close) router.back();
    } catch (e) {
      if (isConflict(e)) {
        await refreshPal(pal.id).catch(() => null);
        setError("This Pal changed somewhere else. Its newest settings are shown; choose again.");
      } else setError(errorText(e, "save the model"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Stack.Screen
        options={{
          title: "Model",
          headerStyle: { backgroundColor: colors.grouped },
          headerRight: () => <IconButton name="xmark" label="Close" onPress={() => router.back()} />,
        }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1, backgroundColor: colors.grouped }}
        contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space["3xl"] }}
      >
        <ErrorBanner error={error} />
        {!pal ? (
          <T tone="secondary">This Pal is gone. Close this and open the Pals list again.</T>
        ) : (
          <>
            {modelChosen(current) ? null : <SectionFooter inset>{`Choose a model before ${pal.profile.name} can answer.`}</SectionFooter>}
            <PalModelPicker value={current} busy={busy} onChange={(model, close) => void save(model, close)} />
          </>
        )}
      </ScrollView>
    </>
  );
}

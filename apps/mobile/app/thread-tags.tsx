// Edit a thread's tags (#307): one comma-separated field, saved with
// `threads.update`. The daemon normalizes (at most 8 tags of 24 characters);
// clearing the field removes every tag.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Platform, ScrollView } from "react-native";
import { formatThreadTags, parseThreadTags } from "../../../packages/koko-client/src/threadTags";
import { errorText, mutate } from "../src/state/runtime";
import { HeaderActions } from "../src/ui/ActionMenu";
import { haptics } from "../src/ui/haptics";
import { Button, ErrorBanner, Field, T } from "../src/ui/primitives";
import { space, useTheme } from "../src/ui/theme";

export default function ThreadTags() {
  const { threadId = "", tags: current = "" } = useLocalSearchParams<{ threadId: string; tags?: string }>();
  const { colors } = useTheme();
  const [text, setText] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const next = parseThreadTags(text);
  const ready = formatThreadTags(next) !== formatThreadTags(parseThreadTags(current)) && !busy;
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      await mutate("threads.update", { thread_id: threadId, tags: next });
      haptics.success();
      router.back();
    } catch (e) {
      setError(errorText(e, "save the tags"));
      setBusy(false);
    }
  };
  return (
    <>
      <Stack.Screen options={{ title: "Tags", headerStyle: { backgroundColor: colors.grouped } }} />
      {Platform.OS === "ios" && (
        <HeaderActions buttons={[{ title: "Save", prominent: true, disabled: !ready, onPress: () => void save() }]} />
      )}
      <ScrollView
        style={{ flex: 1, backgroundColor: colors.grouped }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.lg, gap: space.lg }}
      >
        <Field
          label="Tags"
          placeholder="urgent, waiting"
          value={text}
          onChangeText={setText}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="done"
          onSubmitEditing={() => void save()}
        />
        <T variant="caption" tone="secondary">
          Separate tags with commas. Up to 8 tags, shown on the thread in your lists and usable as a filter. Tags are
          yours only; the agent never sees them.
        </T>
        <ErrorBanner error={error} />
        {Platform.OS !== "ios" && (
          <Button role="prominent" busy={busy} disabled={!ready} onPress={() => void save()}>
            Save
          </Button>
        )}
      </ScrollView>
    </>
  );
}

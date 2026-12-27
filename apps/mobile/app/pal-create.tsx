// New Pal (#248): a name and a model (the two things it needs), a self-introduction, an emoji, and a personality with its live
// character count. A preset from the menu fills only the fields not touched yet. Create stays off and says what is
// missing until it can run; a started form asks before it closes. Creating opens the new Pal's conversation.
import { router, Stack, usePreventRemove } from "expo-router";
import { useRef, useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { findModel } from "../../../packages/koko-client/src/models";
import { PalModelPicker } from "../src/features/PalModelPicker";
import { EmojiChoices, openPalChat } from "../src/features/Pals";
import { createPal, usePals } from "../src/state/pals";
import { applyPreset, charCount, createParams, createProblem, EMPTY_PAL_DRAFT, hueColor, modelChosen, type PalDraft, type PalDraftField } from "../src/state/palsModel";
import { PAL_SOUL_MAX_CHARS } from "../src/state/protocol";
import { problemFor, useApp } from "../src/state/runtime";
import { HeaderActions } from "../src/ui/ActionMenu";
import { Alert } from "../src/ui/Alert";
import { haptics } from "../src/ui/haptics";
import { InsetGroup, ListRow } from "../src/ui/List";
import { Button, ErrorBanner, Field, T } from "../src/ui/primitives";
import { radius, space, useTheme } from "../src/ui/theme";

export default function PalCreate() {
  const { colors } = useTheme();
  const { presets } = usePals();
  const [draft, setDraft] = useState<PalDraft>(EMPTY_PAL_DRAFT);
  const [touched, setTouched] = useState<ReadonlySet<PalDraftField>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [leaving, setLeaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const app = useApp();
  const picked = modelChosen(draft.model) ? draft.model : null;
  const modelName = picked
    ? (findModel(app.providers.find((item) => item.kind === picked.provider?.kind)?.models ?? [], picked.model!)?.display_name ?? picked.model!)
    : "Choose a model";
  const problem = createProblem(draft);
  const started = touched.size > 0 || draft !== EMPTY_PAL_DRAFT;

  const change = (field: PalDraftField, value: string) => {
    setDraft((old) => ({ ...old, [field]: value }));
    setTouched((old) => (old.has(field) ? old : new Set([...old, field])));
  };

  // Leaving a started form asks first.
  const disablePrevention = useRef<() => void>(() => {});
  disablePrevention.current = usePreventRemove(started && !leaving && !busy, () => {
    Alert.alert("Discard this Pal?", "What you entered is not saved.", [
      { text: "Keep editing", style: "cancel" },
      {
        text: "Discard",
        style: "destructive",
        onPress: () => {
          disablePrevention.current();
          setLeaving(true);
          router.back();
        },
      },
    ]);
  });

  const create = async () => {
    if (busy || problem) return;
    setBusy(true);
    setError("");
    try {
      const pal = await createPal(createParams(draft));
      haptics.success();
      setLeaving(true);
      router.back();
      void openPalChat(pal);
    } catch (e) {
      const failure = problemFor(e, "create the Pal");
      setError(failure.body ? `${failure.title}. ${failure.body}` : failure.title);
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1, backgroundColor: colors.grouped }}>
      <Stack.Screen options={{ title: "New Pal", headerStyle: { backgroundColor: colors.grouped }, gestureEnabled: !started }} />
      <HeaderActions
        buttons={Platform.OS === "ios" ? [{ title: "Create", prominent: true, disabled: !!problem || busy, onPress: () => void create() }] : []}
        menu={
          presets.length
            ? {
                label: "Start from a preset",
                title: "Fills only what you haven't typed",
                items: presets.map((preset) => ({
                  title: preset.name,
                  subtitle: preset.description || undefined,
                  onPress: () => setDraft((old) => applyPreset(old, touched, preset)),
                })),
              }
            : undefined
        }
      />
      <ScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{ padding: space.lg, gap: space.lg, paddingBottom: space["3xl"] }}
      >
        <View style={{ alignItems: "center", paddingVertical: space.sm }}>
          <View
            style={{
              width: 64,
              height: 64,
              borderRadius: radius.full,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: hueColor(draft.hue ?? 210, draft.emoji.trim() ? 0.18 : 1),
            }}
          >
            <T style={{ fontSize: draft.emoji.trim() ? 34 : 28, lineHeight: 42 }} tone={draft.emoji.trim() ? "ink" : "onAccent"} maxFontSizeMultiplier={1}>
              {draft.emoji.trim() || Array.from(draft.name.trim())[0]?.toUpperCase() || "?"}
            </T>
          </View>
        </View>
        <Field
          label="Name"
          placeholder="What should it be called?"
          value={draft.name}
          onChangeText={(name) => change("name", name.replace(/\n/g, ""))}
          editable={!busy}
          returnKeyType="next"
        />
        <Field
          label="Self-introduction"
          placeholder="I keep your week in order and remember what matters to you."
          value={draft.description}
          onChangeText={(description) => change("description", description)}
          editable={!busy}
          multiline
          style={{ minHeight: 72, textAlignVertical: "top" }}
        />
        <View style={{ gap: space.sm }}>
          <Field
            label="Avatar"
            placeholder="One emoji, or leave empty for the first letter"
            value={draft.emoji}
            onChangeText={(emoji) => change("emoji", emoji.trim())}
            editable={!busy}
            maxLength={16}
          />
          <EmojiChoices value={draft.emoji} onChange={(emoji) => change("emoji", emoji)} disabled={busy} />
        </View>
        <View style={{ gap: space.xs }}>
          <Field
            label="Personality"
            placeholder="How it talks and what it cares about. Leave empty to write one from the name and introduction."
            value={draft.soul}
            onChangeText={(soul) => change("soul", soul)}
            editable={!busy}
            multiline
            style={{ minHeight: 160, textAlignVertical: "top" }}
          />
          <T variant="footnote" tone={Array.from(draft.soul).length > PAL_SOUL_MAX_CHARS ? "negative" : "muted"} style={{ textAlign: "right" }}>
            {charCount(draft.soul, PAL_SOUL_MAX_CHARS)}
          </T>
        </View>
        <View>
          <InsetGroup>
            <ListRow title="Model" leading="cpu" value={modelName} disabled={busy} onPress={() => setPicking((open) => !open)} />
          </InsetGroup>
          {picking ? (
            <PalModelPicker
              value={draft.model}
              busy={busy}
              onChange={(model, done) => {
                setDraft((old) => ({ ...old, model }));
                if (done) setPicking(false);
              }}
            />
          ) : null}
        </View>
        <ErrorBanner error={error} />
        {problem ? (
          <T variant="footnote" tone="secondary" accessibilityLiveRegion="polite">
            {problem}
          </T>
        ) : null}
        {Platform.OS !== "ios" ? (
          <Button role="prominent" busy={busy} disabled={!!problem} onPress={() => void create()}>
            Create
          </Button>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

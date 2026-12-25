// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// One page of a Pal's panel with an explicit Save (#248): Profile (name, introduction, emoji), Personality (its soul),
// or What you know about me. Save sends only what changed, naming the version the page started from. When a newer
// copy lands while you edit (another device, or the Pal's folder), the page says so, keeps your text, shows the newer
// one, and lets you load it or keep yours. Leaving with unsaved changes asks first.
import { router, Stack, useLocalSearchParams, usePreventRemove } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { EmojiChoices } from "../src/features/Pals";
import { refreshPal, updatePal, usePal } from "../src/state/pals";
import { charCount, editChanges, editDirty, editDraftOf, editProblem, isConflict, type PalEditDraft, type PalEditPage } from "../src/state/palsModel";
import { PAL_SOUL_MAX_CHARS, PAL_USER_CONTEXT_MAX_CHARS, type Pal } from "../src/state/protocol";
import { problemFor } from "../src/state/runtime";
import { HeaderActions } from "../src/ui/ActionMenu";
import { Alert } from "../src/ui/Alert";
import { haptics } from "../src/ui/haptics";
import { Button, Empty, ErrorBanner, Field, T } from "../src/ui/primitives";
import { showToast } from "../src/ui/Toast";
import { radius, space, useTheme } from "../src/ui/theme";

const TITLES: Record<PalEditPage, string> = { profile: "Profile", soul: "Personality", user_context: "What you know about me" };

const pageOf = (value: string | undefined): PalEditPage => (value === "soul" || value === "user_context" ? value : "profile");

/** The newer copy's value for this page, shown beside the person's own text during a conflict. */
function newerText(page: PalEditPage, pal: Pal): string {
  if (page === "soul") return pal.profile.soul;
  if (page === "user_context") return pal.profile.user_context;
  return [pal.profile.name, pal.profile.description].filter((line) => line.trim()).join("\n");
}

export default function PalEdit() {
  const params = useLocalSearchParams<{ palId?: string; page?: string }>();
  const page = pageOf(params.page);
  const latest = usePal(params.palId);
  const { colors } = useTheme();
  // The copy this page started from: Save names its version, and a newer `latest` while dirty is a conflict.
  const [base, setBase] = useState<Pal | undefined>(latest);
  const [draft, setDraft] = useState<PalEditDraft | null>(latest ? editDraftOf(latest) : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [leaving, setLeaving] = useState(false);

  const dirty = !!base && !!draft && editDirty(page, base, draft);
  const conflict = dirty && !!latest && !!base && latest.version !== base.version;
  const problem = draft ? editProblem(page, draft) : null;

  // Untouched, the page follows the newest copy without asking.
  useEffect(() => {
    if (!latest || dirty) return;
    if (base?.version !== latest.version || !draft) {
      setBase(latest);
      setDraft(editDraftOf(latest));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latest?.version, latest?.id]);

  const disablePrevention = useRef<() => void>(() => {});
  disablePrevention.current = usePreventRemove(dirty && !leaving && !busy, () => {
    Alert.alert("Discard your changes?", `${TITLES[page]} has unsaved changes.`, [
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

  if (!latest || !base || !draft)
    return (
      <View style={{ flex: 1, backgroundColor: colors.grouped }}>
        <Stack.Screen options={{ title: TITLES[page] }} />
        <Empty icon="sparkle" title="This Pal is gone" detail="It was deleted or isn't on this computer." />
      </View>
    );

  const patch = (change: Partial<PalEditDraft>) => setDraft((old) => (old ? { ...old, ...change } : old));

  const save = async () => {
    if (busy || !dirty || conflict || problem) return;
    setBusy(true);
    setError("");
    try {
      await updatePal({ pal_id: base.id, expected_version: base.version, ...editChanges(page, base, draft) });
      haptics.success();
      showToast(`${TITLES[page]} saved`);
      setLeaving(true);
      router.back();
    } catch (e) {
      if (isConflict(e)) {
        // The newer copy shows beside the person's text; their text stays.
        const fresh = await refreshPal(base.id).catch(() => null);
        if (!fresh || fresh.version === base.version) setError("A newer copy was saved, but it couldn't be read. Try again.");
      } else {
        const failure = problemFor(e, `save the ${TITLES[page].toLowerCase()}`);
        setError(failure.body ? `${failure.title}. ${failure.body}` : failure.title);
      }
      setBusy(false);
    }
  };

  const loadNewer = () => {
    setBase(latest);
    setDraft(editDraftOf(latest));
    setError("");
  };
  // Keep mine: the person's text now stands against the newer copy, and Save replaces it.
  const keepMine = () => {
    setBase(latest);
    setError("");
  };

  const editable = !busy && !conflict;
  const canSave = dirty && !conflict && !problem && !busy;
  const avatarImage = page === "profile" && latest.profile.avatar?.kind === "image" && !draft.emoji.trim();

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1, backgroundColor: colors.grouped }}>
      <Stack.Screen options={{ title: TITLES[page], headerStyle: { backgroundColor: colors.grouped }, gestureEnabled: !dirty }} />
      {Platform.OS === "ios" ? <HeaderActions buttons={[{ title: "Save", prominent: true, disabled: !canSave, onPress: () => void save() }]} /> : null}
      <ScrollView
        style={{ flex: 1 }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{ padding: space.lg, gap: space.lg, paddingBottom: space["3xl"] }}
      >
        {conflict ? (
          <View accessibilityRole="alert" style={{ padding: space.md, borderRadius: radius.md, backgroundColor: colors.warningSoft, gap: space.sm }}>
            <T variant="label" tone="warning">
              Changed somewhere else
            </T>
            <T variant="footnote" tone="warning">
              A newer copy was saved while you edited. Your text is below; the newer one is here.
            </T>
            <View style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface }}>
              <T variant="footnote" tone="secondary" numberOfLines={8} selectable>
                {newerText(page, latest) || "Empty"}
              </T>
            </View>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <View style={{ flex: 1 }}>
                <Button size="medium" onPress={loadNewer}>
                  Load newer copy
                </Button>
              </View>
              <View style={{ flex: 1 }}>
                <Button size="medium" onPress={keepMine}>
                  Keep mine
                </Button>
              </View>
            </View>
          </View>
        ) : null}

        {page === "profile" ? (
          <>
            <Field label="Name" value={draft.name} editable={editable} onChangeText={(name) => patch({ name: name.replace(/\n/g, "") })} returnKeyType="next" />
            <Field
              label="Self-introduction"
              value={draft.description}
              editable={editable}
              multiline
              onChangeText={(description) => patch({ description })}
              style={{ minHeight: 72, textAlignVertical: "top" }}
            />
            <View style={{ gap: space.sm }}>
              <Field
                label="Avatar"
                placeholder={avatarImage ? "Uses an uploaded image" : "One emoji"}
                value={draft.emoji}
                editable={editable}
                maxLength={16}
                onChangeText={(emoji) => patch({ emoji: emoji.trim() })}
              />
              <EmojiChoices value={draft.emoji} onChange={(emoji) => patch({ emoji })} disabled={!editable} />
              {avatarImage ? (
                <T variant="footnote" tone="muted">
                  This Pal uses an uploaded image. Pick an emoji to replace it, or change the image on your computer.
                </T>
              ) : null}
            </View>
          </>
        ) : (
          <View style={{ gap: space.xs }}>
            <Field
              label={TITLES[page]}
              hideLabel
              placeholder={page === "soul" ? "How it talks and what it cares about" : "What this Pal should know about you"}
              value={page === "soul" ? draft.soul : draft.user_context}
              editable={editable}
              multiline
              onChangeText={(text) => patch(page === "soul" ? { soul: text } : { user_context: text })}
              style={{ minHeight: 260, textAlignVertical: "top" }}
            />
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.md }}>
              <T variant="footnote" tone="muted" style={{ flex: 1 }}>
                {page === "soul" ? "Who this Pal is. It applies from its next session." : "It applies from the Pal's next session."}
              </T>
              <T variant="footnote" tone={problem ? "negative" : "muted"}>
                {charCount(page === "soul" ? draft.soul : draft.user_context, page === "soul" ? PAL_SOUL_MAX_CHARS : PAL_USER_CONTEXT_MAX_CHARS)}
              </T>
            </View>
          </View>
        )}

        <ErrorBanner error={error} />
        {problem && dirty ? (
          <T variant="footnote" tone="negative" accessibilityLiveRegion="polite">
            {problem}
          </T>
        ) : null}
        {Platform.OS !== "ios" ? (
          <Button role="prominent" busy={busy} disabled={!canSave} onPress={() => void save()}>
            Save
          </Button>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

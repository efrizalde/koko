// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// One memory (#248 §2), opened from a Pal's or a project's memory list or from a receipt under a reply: read it, edit its title and
// text with an explicit Save, or delete it. Save and delete name the time the entry was opened at; when a Pal changed
// it meanwhile, the page shows the latest copy and asks: Use latest, or Keep mine (saved over it).
import { router, Stack, useLocalSearchParams, usePreventRemove } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { deleteMemory, readMemory, subscribeMemoryChanges, updateMemory, usePal } from "../src/state/pals";
import { isConflict, memoryChangeHits, memoryEditProblem, memoryScope, memoryTypeTitle, projectMemorySource, type MemoryScopeKey } from "../src/state/palsModel";
import { MEMORY_TITLE_MAX_CHARS, type MemoryEntry } from "../src/state/protocol";
import { problemFor } from "../src/state/runtime";
import { HeaderActions } from "../src/ui/ActionMenu";
import { Alert } from "../src/ui/Alert";
import { Badge } from "../src/ui/Badge";
import { haptics } from "../src/ui/haptics";
import { Button, Empty, ErrorBanner, Field, T } from "../src/ui/primitives";
import { showToast } from "../src/ui/Toast";
import { radius, space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";

/** The daemon's NOT_FOUND code. */
const NOT_FOUND = -32003;
const notFound = (e: unknown) => {
  const error = e as { code?: number; data?: { problem?: { kind?: string } } } | null;
  return error?.data?.problem?.kind === "not_found" || error?.code === NOT_FOUND;
};

export default function MemoryEntryScreen() {
  const params = useLocalSearchParams<{ palId?: string; projectId?: string; scope?: string; name?: string }>();
  const key: MemoryScopeKey = params.scope === "user" ? "user" : params.scope === "project" ? "project" : "pal";
  const ownerId = (key === "project" ? params.projectId : params.palId) ?? "";
  const name = params.name ?? "";
  const pal = usePal(params.palId);
  const { colors } = useTheme();
  const scope = memoryScope(key, ownerId);
  const [entry, setEntry] = useState<MemoryEntry | null>(null);
  const [missing, setMissing] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ title: "", body: "" });
  /** When the entry was opened for this edit: a later change is a conflict. */
  const [openedAt, setOpenedAt] = useState<string | null>(null);
  const [latest, setLatest] = useState<MemoryEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [leaving, setLeaving] = useState(false);
  const live = useRef({ editing, openedAt });
  live.current = { editing, openedAt };

  const dirty = editing && !!entry && (draft.title !== entry.title || draft.body !== entry.body);
  const problem = editing ? memoryEditProblem(draft, key === "project") : null;
  const scopeName = key === "user" ? "About you" : key === "project" ? "Project memory" : (pal?.profile.name ?? "Pal");
  /** Who may have changed it meanwhile. */
  const editor = key === "user" ? "A Pal" : key === "project" ? "An agent" : scopeName;

  const load = useCallback(async () => {
    try {
      const fresh = await readMemory(memoryScope(key, ownerId), name);
      setMissing(false);
      setLoadError("");
      if (!live.current.editing) setEntry(fresh);
      // Changed while being edited: show the latest beside the person's text.
      else if (live.current.openedAt && fresh.updated_at !== live.current.openedAt) setLatest(fresh);
    } catch (e) {
      if (notFound(e)) setMissing(true);
      else setLoadError(problemFor(e, "open the memory").title);
    }
  }, [key, ownerId, name]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(
    () =>
      subscribeMemoryChanges((change) => {
        if (memoryChangeHits(change, memoryScope(key, ownerId), name)) void load();
      }),
    [key, ownerId, name, load],
  );

  const disablePrevention = useRef<() => void>(() => {});
  disablePrevention.current = usePreventRemove(dirty && !leaving && !busy, () => {
    Alert.alert("Discard your changes?", "This memory has unsaved changes.", [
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

  const startEdit = () => {
    if (!entry) return;
    setDraft({ title: entry.title, body: entry.body });
    setOpenedAt(entry.updated_at);
    setLatest(null);
    setError("");
    setEditing(true);
  };
  const stopEdit = () => {
    setEditing(false);
    setLatest(null);
    setError("");
  };
  const cancelEdit = () => {
    if (!dirty) return stopEdit();
    Alert.alert("Discard your changes?", "This memory has unsaved changes.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: stopEdit },
    ]);
  };

  const save = async (force = false) => {
    if (busy || problem) return;
    setBusy(true);
    setError("");
    try {
      const saved = await updateMemory(scope, name, { title: draft.title.trim(), body: draft.body }, openedAt, force);
      setEntry(saved);
      stopEdit();
      haptics.success();
      showToast("Memory saved");
    } catch (e) {
      if (isConflict(e)) {
        const fresh = await readMemory(scope, name).catch(() => null);
        if (fresh) setLatest(fresh);
        else setError("A newer copy was saved, but it couldn't be read. Try again.");
      } else {
        const failure = problemFor(e, "save the memory");
        setError(failure.body ? `${failure.title}. ${failure.body}` : failure.title);
      }
    } finally {
      setBusy(false);
    }
  };

  const takeLatest = () => {
    if (!latest) return;
    setEntry(latest);
    stopEdit();
  };

  const remove = async (force = false) => {
    if (!entry || busy) return;
    setBusy(true);
    try {
      await deleteMemory(scope, name, entry.updated_at, force);
      showToast("Memory deleted");
      setLeaving(true);
      router.back();
    } catch (e) {
      if (isConflict(e))
        Alert.alert("This memory changed", `${editor} changed it since you opened it.`, [
          { text: "Cancel", style: "cancel", onPress: () => void load() },
          { text: "Delete anyway", style: "destructive", onPress: () => void remove(true) },
        ]);
      else {
        const failure = problemFor(e, "delete the memory");
        Alert.alert(failure.title, failure.body, [{ text: "OK" }]);
      }
    } finally {
      setBusy(false);
    }
  };
  const confirmRemove = () => {
    if (!entry) return;
    Alert.alert(`Delete “${entry.title}”?`, `${key === "project" ? "Agents in this project" : "The Pal"} won't remember it anymore. This can't be undone.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => void remove() },
    ]);
  };

  const conflict = editing && !!latest;
  const canSave = editing && dirty && !problem && !busy && !conflict;
  const updated = entry ? new Date(entry.updated_at) : null;

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1, backgroundColor: colors.grouped }}>
      <Stack.Screen options={{ title: editing ? "Edit memory" : "Memory", headerStyle: { backgroundColor: colors.grouped }, gestureEnabled: !dirty }} />
      {entry && !missing ? (
        <HeaderActions
          buttons={
            editing
              ? Platform.OS === "ios"
                ? [
                    { title: "Cancel", onPress: cancelEdit },
                    { title: "Save", prominent: true, disabled: !canSave, onPress: () => void save() },
                  ]
                : [{ title: "Cancel", onPress: cancelEdit }]
              : [{ title: "Edit", disabled: busy, onPress: startEdit }]
          }
        />
      ) : null}
      <ScrollView
        style={{ flex: 1 }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{ padding: space.lg, gap: space.lg, paddingBottom: space["3xl"] }}
      >
        {missing ? (
          <Empty icon="brain" title="This memory is gone" detail="It was deleted or merged into another one." />
        ) : !entry ? (
          loadError ? <ErrorBanner error={loadError} onRetry={() => void load()} /> : <Working label="Loading memory" />
        ) : !editing ? (
          <>
            <View style={{ gap: space.xs }}>
              <T variant="title" selectable>
                {entry.title}
              </T>
              {key === "project" ? (
                <View style={{ flexDirection: "row", paddingVertical: space["2xs"] }}>
                  <Badge>Experimental</Badge>
                </View>
              ) : null}
              <T variant="footnote" tone="muted">
                {[scopeName, memoryTypeTitle(entry), updated && !Number.isNaN(updated.getTime()) ? `Updated ${updated.toLocaleString()}` : ""].filter(Boolean).join(" · ")}
              </T>
            </View>
            {entry.body ? (
              <T variant="prose" selectable>
                {entry.body}
              </T>
            ) : null}
            {entry.project ? (
              <T variant="footnote" tone="muted">
                {projectMemorySource(entry.project)}
              </T>
            ) : null}
            <Button role="destructive" busy={busy} onPress={confirmRemove}>
              Delete
            </Button>
          </>
        ) : (
          <>
            {conflict && latest ? (
              <View accessibilityRole="alert" style={{ padding: space.md, borderRadius: radius.md, backgroundColor: colors.warningSoft, gap: space.sm }}>
                <T variant="label" tone="warning">
                  {`${editor} changed this memory`}
                </T>
                <T variant="footnote" tone="warning">
                  Your text is below. This is the latest copy:
                </T>
                <View style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface, gap: space.xs }}>
                  <T variant="label" numberOfLines={2} selectable>
                    {latest.title}
                  </T>
                  <T variant="footnote" tone="secondary" numberOfLines={8} selectable>
                    {latest.body}
                  </T>
                </View>
                <View style={{ flexDirection: "row", gap: space.sm }}>
                  <View style={{ flex: 1 }}>
                    <Button size="medium" disabled={busy} onPress={takeLatest}>
                      Use latest
                    </Button>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Button size="medium" busy={busy} disabled={!!problem} onPress={() => void save(true)}>
                      Keep mine
                    </Button>
                  </View>
                </View>
              </View>
            ) : null}
            <Field
              label="Title"
              value={draft.title}
              editable={!busy}
              maxLength={MEMORY_TITLE_MAX_CHARS + 20}
              onChangeText={(title) => setDraft((old) => ({ ...old, title: title.replace(/\n/g, "") }))}
            />
            <Field
              label="Text"
              value={draft.body}
              editable={!busy}
              multiline
              onChangeText={(body) => setDraft((old) => ({ ...old, body }))}
              style={{ minHeight: 220, textAlignVertical: "top" }}
            />
            <T variant="footnote" tone="muted">
              {key === "project" ? "Agents see the change from their next session." : "The first sentence becomes its summary. Pals see the change from their next session."}
            </T>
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
          </>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

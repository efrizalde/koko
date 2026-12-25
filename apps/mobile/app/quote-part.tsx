import { router } from "expo-router";
import { useState } from "react";
import { TextInput, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { createNote } from "../src/state/notes";
import { savedMessageMarkdown } from "../src/state/notesModel";
import {
  clearPendingQuotePart,
  newChatFromPart,
  pendingQuotePart,
  quotePart,
} from "../src/state/quote";
import { selectedQuoteText } from "../src/state/quoteChipsModel";
import { errorText, getState } from "../src/state/runtime";
import { Button, Empty, Page, T } from "../src/ui/primitives";
import { showToast } from "../src/ui/Toast";
import { gutter, radius, space, useTheme, useType } from "../src/ui/theme";

/**
 * Pick the part of a message to quote (#39). The transcript has no text
 * selection surface, so the message opens here in a field that cannot be
 * edited: long-press and drag the handles over the part, then Quote holds
 * exactly that selection as a citation chip. New chat seeds a chat with
 * the same selection, and Save to note keeps it as an excerpt anchored to
 * its message (#312).
 */
export default function QuotePart() {
  const { colors } = useTheme();
  const typography = useType();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [pending] = useState(pendingQuotePart);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [saving, setSaving] = useState(false);

  if (!pending)
    return (
      <Page>
        <Empty
          icon="quote.bubble"
          title="Nothing to quote"
          detail="Long-press a message and choose Quote part."
        />
      </Page>
    );

  const selected = selectedQuoteText(pending.text, selection);
  // Quote returns to the thread; New chat navigates to the new-chat
  // composer itself, so it must not also pop this sheet.
  const act = (run: (text: string) => void, back: boolean) => {
    if (!selected || saving) return;
    clearPendingQuotePart();
    run(selected);
    if (back) router.back();
  };
  // The excerpt lands in a new note in the source thread's project, with
  // the same From link a whole-message save writes, so opening it jumps
  // back to this message. A failed save keeps the sheet and its selection.
  const saveToNote = async () => {
    if (!selected || saving) return;
    setSaving(true);
    try {
      const thread = getState().threads.find((candidate) => candidate.id === pending.source.threadId);
      const body = savedMessageMarkdown(selected, thread?.title ?? "", pending.source.threadId, pending.source.seq);
      const note = await createNote({ projectId: thread?.project_id ?? null, body });
      clearPendingQuotePart();
      router.back();
      showToast("Saved to a new note", {
        title: "Open",
        onPress: () => router.push({ pathname: "/note", params: { id: note.id } }),
      });
    } catch (e) {
      showToast(errorText(e, "save the note"));
      setSaving(false);
    }
  };

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: colors.background,
        paddingHorizontal: gutter(width),
        paddingTop: space.md,
        paddingBottom: Math.max(insets.bottom, space.lg),
        gap: space.md,
      }}
    >
      <T variant="footnote" tone="secondary">
        {selected ? "Quote or save the selected part." : "Select the part to quote or save."}
      </T>
      <TextInput
        value={pending.text}
        multiline
        autoFocus
        caretHidden
        showSoftInputOnFocus={false}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        smartInsertDelete={false}
        textAlignVertical="top"
        accessibilityLabel="Message text. Select the part to quote or save."
        selectionColor={colors.accent}
        underlineColorAndroid="transparent"
        onChangeText={() => {}}
        onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
        style={[
          typography.body,
          {
            flex: 1,
            color: colors.ink,
            backgroundColor: colors.surface,
            borderColor: colors.line,
            borderWidth: 1,
            borderRadius: radius.md,
            paddingHorizontal: space.lg,
            paddingVertical: space.md,
          },
        ]}
      />
      {/* Quote is the sheet's one primary. Save to note and New chat step
          down full width, so their labels fit at 320pt. */}
      <View style={{ gap: space.sm }}>
        <Button
          role="prominent"
          icon="quote.bubble"
          disabled={!selected || saving}
          onPress={() => act((text) => quotePart(text, pending.source), true)}
        >
          Quote
        </Button>
        <Button
          role="tinted"
          icon="note.text.badge.plus"
          busy={saving}
          disabled={!selected}
          onPress={() => void saveToNote()}
        >
          Save to note
        </Button>
        <Button
          role="tinted"
          icon="square.and.pencil"
          disabled={!selected || saving}
          onPress={() => act((text) => newChatFromPart(text, pending.source), false)}
        >
          New chat
        </Button>
      </View>
    </View>
  );
}

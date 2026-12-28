import { router } from "expo-router";
import { useState } from "react";
import { TextInput, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { createNote } from "../src/state/notes";
import { savedMessageMarkdown } from "../src/state/notesModel";
import { createSideChat } from "../src/features/sideChatActions";
import {
  clearPendingQuotePart,
  newChatFromPart,
  pendingQuotePart,
  quoteIntoThread,
  quotePart,
} from "../src/state/quote";
import { savedExcerptSelection, selectedQuoteText } from "../src/state/quoteChipsModel";
import { errorText, getState, useListedThread } from "../src/state/runtime";
import { sideChatRefusal } from "../src/state/sideChatModel";
import { failedToast } from "../src/ui/failedToast";
import { Button, Empty, Page, T } from "../src/ui/primitives";
import { showToast } from "../src/ui/Toast";
import { gutter, radius, space, useTheme, useType } from "../src/ui/theme";

/**
 * Pick the part of a message to quote (#39). The transcript has no text
 * selection surface, so the message opens here in a field that cannot be
 * edited: long-press and drag the handles over the part, then Quote holds
 * exactly that selection as a citation chip. New chat and Side chat seed
 * that chat with the same selection, and Save to note keeps it as an
 * excerpt anchored to its message (#312).
 */
export default function QuotePart() {
  const { colors } = useTheme();
  const typography = useType();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [pending] = useState(pendingQuotePart);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [comment, setComment] = useState("");
  const [saving, setSaving] = useState(false);
  const [startingSide, setStartingSide] = useState(false);
  const parent = useListedThread(pending?.source.threadId);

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
    if (!selected || saving || startingSide) return;
    clearPendingQuotePart();
    run(selected);
    if (back) router.back();
  };
  // The excerpt lands in a new note in the source thread's project, with
  // the same From link a whole-message save writes, so opening it jumps
  // back to this message. Like desktop, the excerpt is bounded to the
  // quote cap and a selection inside a code block stays code. A failed
  // save keeps the sheet and its selection.
  const saveToNote = async () => {
    if (!selected || saving) return;
    setSaving(true);
    try {
      const thread = getState().threads.find((candidate) => candidate.id === pending.source.threadId);
      const excerpt = savedExcerptSelection(pending.text, selection);
      const body = savedMessageMarkdown(excerpt.text, thread?.title ?? "", pending.source.threadId, pending.source.seq, { codeLanguage: excerpt.codeLanguage, comment });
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
  // A side chat cannot start from every thread (a side chat itself, an
  // archived thread); those sheets simply do not offer it, like the thread
  // menu and the composer entry.
  const canSideChat = !!parent && sideChatRefusal(parent) === null;
  const startSideChat = async () => {
    if (!selected || !parent || startingSide) return;
    setStartingSide(true);
    try {
      // Replace this sheet with the side chat, seeded before it opens, so
      // back returns to the parent thread and the chip is already held.
      await createSideChat(parent, {
        replace: true,
        seed: (threadId) => quoteIntoThread(threadId, selected, pending.source),
      });
      clearPendingQuotePart();
    } catch (e) {
      // The sheet and its selection stay, so Quote or a retry still works.
      failedToast(e, "start a side chat", { params: { thread_id: parent.id } });
      setStartingSide(false);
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
      {/* The comment rides along only when saving to a note, in the
          saver's own words between the quote and its From link. */}
      <TextInput
        value={comment}
        onChangeText={setComment}
        editable={!saving}
        placeholder="Add a comment (optional)"
        placeholderTextColor={colors.muted}
        accessibilityLabel="Comment on this excerpt, optional"
        returnKeyType="done"
        style={[
          typography.body,
          {
            minHeight: 48,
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
      {/* Quote is the sheet's one primary. Save to note steps down full
          width, and the two seeded chats share a quieter row. */}
      <View style={{ gap: space.sm }}>
        <Button
          role="prominent"
          icon="quote.bubble"
          disabled={!selected || saving || startingSide}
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
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <View style={{ flex: 1 }}>
            <Button
              role="tinted"
              icon="square.and.pencil"
              disabled={!selected || saving || startingSide}
              onPress={() => act((text) => newChatFromPart(text, pending.source), false)}
            >
              New chat
            </Button>
          </View>
          {canSideChat && (
            <View style={{ flex: 1 }}>
              <Button
                role="tinted"
                icon="bubble.left.and.bubble.right"
                label="Side chat with this quote"
                busy={startingSide}
                disabled={!selected}
                onPress={() => void startSideChat()}
              >
                Side chat
              </Button>
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

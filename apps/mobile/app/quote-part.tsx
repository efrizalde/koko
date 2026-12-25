import { router } from "expo-router";
import { useState } from "react";
import { TextInput, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { createSideChat } from "../src/features/sideChatActions";
import {
  clearPendingQuotePart,
  newChatFromPart,
  pendingQuotePart,
  quoteIntoThread,
  quotePart,
} from "../src/state/quote";
import { selectedQuoteText } from "../src/state/quoteChipsModel";
import { useListedThread } from "../src/state/runtime";
import { sideChatRefusal } from "../src/state/sideChatModel";
import { failedToast } from "../src/ui/failedToast";
import { Button, Empty, Page, T } from "../src/ui/primitives";
import { gutter, radius, space, useTheme, useType } from "../src/ui/theme";

/**
 * Pick the part of a message to quote (#39). The transcript has no text
 * selection surface, so the message opens here in a field that cannot be
 * edited: long-press and drag the handles over the part, then Quote holds
 * exactly that selection as a citation chip. New chat and Side chat seed
 * that chat with the same selection.
 */
export default function QuotePart() {
  const { colors } = useTheme();
  const typography = useType();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [pending] = useState(pendingQuotePart);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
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
    if (!selected || startingSide) return;
    clearPendingQuotePart();
    run(selected);
    if (back) router.back();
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
        {selected ? "Quote holds the selected part." : "Select the part to quote."}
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
        accessibilityLabel="Message text. Select the part to quote."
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
      {/* Quote is the sheet's one primary; the two seeded chats step down
          to a quieter row. Three across would clip their labels at 320dp. */}
      <View style={{ gap: space.sm }}>
        <Button
          role="prominent"
          icon="quote.bubble"
          disabled={!selected || startingSide}
          onPress={() => act((text) => quotePart(text, pending.source), true)}
        >
          Quote
        </Button>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <View style={{ flex: 1 }}>
            <Button
              role="tinted"
              icon="square.and.pencil"
              disabled={!selected || startingSide}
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

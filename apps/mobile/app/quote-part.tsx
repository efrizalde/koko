import { router } from "expo-router";
import { useState } from "react";
import { TextInput, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  clearPendingQuotePart,
  newChatFromPart,
  pendingQuotePart,
  quotePart,
} from "../src/state/quote";
import { selectedQuoteText } from "../src/state/quoteChipsModel";
import { Button, Empty, Page, T } from "../src/ui/primitives";
import { gutter, radius, space, useTheme, useType } from "../src/ui/theme";

/**
 * Pick the part of a message to quote (#39). The transcript has no text
 * selection surface, so the message opens here in a field that cannot be
 * edited: long-press and drag the handles over the part, then Quote holds
 * exactly that selection as a citation chip. New chat seeds a chat with
 * the same selection.
 */
export default function QuotePart() {
  const { colors } = useTheme();
  const typography = useType();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [pending] = useState(pendingQuotePart);
  const [selection, setSelection] = useState({ start: 0, end: 0 });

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
    if (!selected) return;
    clearPendingQuotePart();
    run(selected);
    if (back) router.back();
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
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <Button
            role="prominent"
            icon="quote.bubble"
            disabled={!selected}
            onPress={() => act((text) => quotePart(text, pending.source), true)}
          >
            Quote
          </Button>
        </View>
        <View style={{ flex: 1 }}>
          <Button
            role="tinted"
            icon="square.and.pencil"
            disabled={!selected}
            onPress={() => act((text) => newChatFromPart(text, pending.source), false)}
          >
            New chat
          </Button>
        </View>
      </View>
    </View>
  );
}

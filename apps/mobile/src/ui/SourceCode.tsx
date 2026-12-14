import { useMemo } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { codeTokens } from "../../../../packages/koko-client/src/codeTokens.ts";
import { useType, useTheme } from "./theme";
export function SourceCode({
  text,
  language,
  padding = 20,
  selected,
  onLinePress,
}: {
  text: string;
  language: string;
  padding?: number;
  /** 1-based inclusive line range to wash, for quoting (#411). */
  selected?: { start: number; end: number } | null;
  /** Tapping a line picks it for quoting; absent keeps plain selectable text. */
  onLinePress?: (line: number) => void;
}) {
  const { colors, dark } = useTheme();
  const typography = useType();
  const tokens = useMemo(() => codeTokens(text, language), [text, language]);
  const palette = {
    plain: colors.ink,
    comment: colors.secondary,
    string: dark ? "#A6D7A5" : "#286A38",
    keyword: dark ? "#C7B4FA" : "#6E3A9F",
    number: dark ? "#EBC08C" : "#945018",
  };
  // The same tokens, split at line breaks so each line can be a tap target.
  const lines = useMemo(() => {
    const out: { text: string; kind: keyof typeof palette }[][] = [[]];
    for (const token of tokens) {
      const parts = token.text.split("\n");
      parts.forEach((part, i) => {
        if (i > 0) out.push([]);
        if (part) out.at(-1)!.push({ text: part, kind: token.kind });
      });
    }
    return out;
  }, [tokens]);
  if (!onLinePress) {
    return (
      <ScrollView horizontal contentContainerStyle={{ padding }}>
        <Text
          selectable
          style={{
            ...typography.mono,
            color: colors.ink,
          }}
        >
          {tokens.map((token, i) => (
            <Text key={i} style={{ color: palette[token.kind] }}>
              {token.text}
            </Text>
          ))}
        </Text>
      </ScrollView>
    );
  }
  const gutterWidth = String(lines.length).length * 8 + 16;
  return (
    <ScrollView horizontal contentContainerStyle={{ paddingVertical: 12, paddingRight: 20 }}>
      <View>
        {lines.map((line, i) => {
          const number = i + 1;
          const washed = selected && number >= selected.start && number <= selected.end;
          return (
            <Pressable
              key={i}
              accessibilityRole="button"
              accessibilityLabel={`Line ${number}`}
              accessibilityState={{ selected: !!washed }}
              onPress={() => onLinePress(number)}
              style={{
                flexDirection: "row",
                minHeight: 24,
                alignItems: "center",
                backgroundColor: washed ? colors.accentSoft : "transparent",
              }}
            >
              <Text
                style={{
                  ...typography.mono,
                  width: gutterWidth,
                  textAlign: "right",
                  paddingRight: 12,
                  color: washed ? colors.accent : colors.muted,
                }}
              >
                {number}
              </Text>
              <Text style={{ ...typography.mono, color: colors.ink }}>
                {line.length
                  ? line.map((token, j) => (
                      <Text key={j} style={{ color: palette[token.kind] }}>
                        {token.text}
                      </Text>
                    ))
                  : " "}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </ScrollView>
  );
}

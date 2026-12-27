// The bar above a comparison run's composer (#42): which run this is, and
// one Switch to the next run started from the same prompt. The desktop
// cross-links siblings in Lineage; on the phone this is the jump between
// them. Renders nothing for an ordinary thread or a lone remaining run.
import { View } from "react-native";
import type { Thread } from "../state/protocol";
import { comparisonSiblings, nextComparisonSibling } from "../state/compareModel";
import { useLists } from "../state/useLists";
import { Button, T } from "../ui/primitives";
import { space } from "../ui/theme";
import { openThread } from "./sideChatActions";

export function CompareBar({ thread }: { thread?: Thread | null }) {
  const lists = useLists(null);
  if (!thread) return null;
  const siblings = comparisonSiblings(lists.threads, thread);
  const next = nextComparisonSibling(lists.threads, thread);
  if (!next) return null;
  const position = siblings.findIndex((t) => t.id === thread.id);
  const nextPosition = siblings.findIndex((t) => t.id === next.id);
  const nextName = next.model || next.title;

  // Text only, like the side chat bar: the words carry the meaning, so an
  // icon would repeat them and borrow a glyph registered to another action.
  // The position is plain text and Switch is the one control; the row wraps
  // instead of clipping at narrow widths and large text sizes.
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: space.sm,
        minHeight: 36,
      }}
    >
      <T variant="caption" tone="secondary" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
        {`Compare ${position + 1} of ${siblings.length}`}
      </T>
      <Button
        role="plain"
        size="small"
        label={`Switch comparison run, ${nextPosition + 1} of ${siblings.length}${nextName ? `, ${nextName}` : ""}`}
        onPress={() => openThread(next.id, true)}
      >
        Switch
      </Button>
    </View>
  );
}

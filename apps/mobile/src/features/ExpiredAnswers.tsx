// A question that expired with typed answers still saved: one quiet strip above
// the composer offering them back. Restore puts the answers into the composer
// as editable text and sends nothing; Dismiss forgets them. Either way the
// saved draft is gone, so the strip shows once.
import { useEffect } from "react";
import { View } from "react-native";
import { expiredRestoreLines } from "../../../../packages/koko-client/src/questionDrafts";
import { expiredQuestion } from "../../../../packages/koko-client/src/requestCards";
import type { Block } from "../state/transcript";
import { clearQuestionDraft, useQuestionDrafts } from "../state/questionDrafts";
import { Button, T } from "../ui/primitives";
import { space } from "../ui/theme";

export function ExpiredAnswersBanner({
  threadId,
  blocks,
  onRestore,
}: {
  threadId: string;
  blocks: readonly Block[];
  onRestore: (lines: string[]) => void;
}) {
  const drafts = useQuestionDrafts();
  // A question resolved any other way (answered elsewhere, auto-answered, turn ended) leaves no restore behind.
  useEffect(() => {
    for (const block of blocks) {
      if (block.kind === "approval" && block.decision && !expiredQuestion(block.approval, block.decision) && drafts[block.approval.id]?.threadId === threadId)
        clearQuestionDraft(block.approval.id);
    }
  }, [blocks, drafts, threadId]);
  const expiredKeys = blocks.flatMap((block) =>
    block.kind === "approval" && expiredQuestion(block.approval, block.decision) ? [block.approval.id] : [],
  );
  const keys = expiredKeys.filter((key) => drafts[key]?.threadId === threadId);
  const lines = expiredRestoreLines(drafts, keys);
  if (!lines.length) return null;
  const forget = () => keys.forEach((key) => clearQuestionDraft(key));
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36 }}>
      <T variant="footnote" style={{ flex: 1 }} numberOfLines={2}>
        {keys.length > 1
          ? "Some questions expired. Your typed answers are saved."
          : "A question expired. Your typed answers are saved."}
      </T>
      <Button role="plain" size="medium" label="Dismiss the saved answers" onPress={forget}>
        Dismiss
      </Button>
      <Button
        role="tinted"
        size="medium"
        label="Restore the saved answers into the composer"
        onPress={() => {
          onRestore(lines);
          forget();
        }}
      >
        Restore answers
      </Button>
    </View>
  );
}

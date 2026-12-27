// The strip a damaged thread shows above its locked composer: the daemon
// marked a stored event unreadable at startup, so the conversation cannot
// be opened or continued. Wording is shared with desktop.
import { View } from "react-native";
import { THREAD_PROBLEM_TITLE, threadHasProblem, threadProblemBody } from "../../../../packages/koko-client/src/threadProblem";
import type { Thread } from "../state/protocol";
import { T } from "../ui/primitives";
import { space } from "../ui/theme";

export function DamagedBanner({ thread }: { thread?: Thread | null }) {
  if (!threadHasProblem(thread)) return null;
  return (
    <View accessible accessibilityLiveRegion="polite" style={{ gap: space.xs, paddingVertical: space.xs }}>
      <T variant="footnote" style={{ fontWeight: "600" }}>
        {THREAD_PROBLEM_TITLE}
      </T>
      <T variant="footnote" tone="secondary">
        {threadProblemBody(thread)}
      </T>
    </View>
  );
}

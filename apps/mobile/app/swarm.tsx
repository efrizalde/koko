import { router, Stack, useLocalSearchParams } from "expo-router";
import { SwarmBoard } from "../src/features/SwarmBoard";
import { space, useTheme } from "../src/ui/theme";

const CONTENT = { padding: space.lg, paddingBottom: space["3xl"] };
const close = () => router.back();

export default function SwarmSheet() {
  const { threadId = "" } = useLocalSearchParams<{ threadId: string }>();
  const { colors } = useTheme();
  return (
    <>
      <Stack.Screen options={{ title: "Swarm", headerStyle: { backgroundColor: colors.grouped } }} />
      <SwarmBoard
        threadId={threadId}
        beforeOpen={close}
        contentInsetAdjustmentBehavior="automatic"
        style={{ backgroundColor: colors.page }}
        contentContainerStyle={CONTENT}
      />
    </>
  );
}

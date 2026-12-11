// The strip an inbound record thread shows above its locked composer: this thread only records tool calls
// another machine made here, so there is no agent to message. The link opens the thread that called.
import { useRouter } from "expo-router";
import { View } from "react-native";
import { inboundBanner } from "../../../../packages/koko-client/src/continueOn";
import { parseThreadLink } from "../../../../packages/koko-client/src/forkMachine";
import type { Thread } from "../state/protocol";
import { machineNameFor } from "../state/runtime";
import { T, Tap } from "../ui/primitives";
import { space } from "../ui/theme";

export function InboundBanner({ thread }: { thread?: Thread | null }) {
  const router = useRouter();
  const banner = inboundBanner(thread, machineNameFor(undefined, thread?.inbound?.machine_id));
  if (!thread || !banner) return null;
  const target = parseThreadLink(banner.open.href);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36 }}>
      <T variant="footnote" style={{ flex: 1 }} numberOfLines={2}>
        {banner.text}
      </T>
      {target ? (
        <Tap
          label={`${banner.open.label} on ${banner.machineName}`}
          onPress={() => router.push({ pathname: "/thread/[id]", params: { id: target.threadId } })}
          style={{ minHeight: 36, justifyContent: "center" }}
        >
          <T variant="footnote" tone="accent">
            Open
          </T>
        </Tap>
      ) : null}
    </View>
  );
}

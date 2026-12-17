// Pinned messages (#282) under the thread note: transcript order, tap lands
// on the exact message in the thread, the pin button unpins. A pin whose
// turn was rewound away stays listed and marked, never silently dropped.
import { router } from "expo-router";
import { useCallback, useMemo } from "react";
import { View } from "react-native";
import { messagePinReverted } from "../../../../packages/koko-client/src/messagePins.ts";
import { rewoundTurnIds } from "../../../../packages/koko-client/src/transcript.ts";
import { requestPinJump, setMessagePin } from "../state/pins";
import { errorText, useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { Icon, IconButton, T, Tap } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { showToast } from "../ui/Toast";

const NO_PINS: NonNullable<ThreadState["pins"]> = [];

export function PinnedMessages({ threadId }: { threadId: string }) {
  const { colors } = useTheme();
  const pins = useThreadValue(threadId, useCallback((snapshot: ThreadState) => snapshot.pins ?? NO_PINS, []));
  const blocks = useThreadValue(threadId, useCallback((snapshot: ThreadState) => snapshot.blocks, []));
  const rewound = useMemo(() => rewoundTurnIds(blocks), [blocks]);
  if (!pins.length) return null;
  return (
    <View style={{ gap: space.sm }}>
      <T variant="footnote" tone="secondary">{`Pinned messages · ${pins.length}`}</T>
      {pins.map((pin) => {
        const reverted = messagePinReverted(pin, rewound);
        return (
          <View
            key={pin.message_id}
            style={{
              flexDirection: "row",
              alignItems: "flex-start",
              gap: space.sm,
              padding: space.md,
              borderRadius: radius.md,
              backgroundColor: colors.card,
              opacity: reverted ? 0.65 : 1,
            }}
          >
            <Tap
              label={`Jump to pinned message: ${pin.preview}`}
              onPress={() => {
                requestPinJump(threadId, pin);
                router.push({ pathname: "/thread/[id]", params: { id: threadId } });
              }}
              style={{ flex: 1, flexDirection: "row", alignItems: "flex-start", gap: space.sm, minHeight: 44 }}
            >
              <View style={{ paddingTop: 2 }}>
                <Icon name="pin.fill" size={15} color={reverted ? colors.muted : colors.accent} />
              </View>
              <View style={{ flex: 1, gap: 2 }}>
                <T variant="subhead" numberOfLines={2}>{pin.preview}</T>
                <T variant="footnote" tone="secondary">
                  {`${pin.role === "user" ? "You" : "Reply"}${reverted ? " · Reverted" : ""}`}
                </T>
              </View>
            </Tap>
            <IconButton
              name="pin.slash"
              label="Unpin message"
              onPress={() => void setMessagePin(threadId, pin.message_id, false).catch((e) => showToast(errorText(e, "unpin this message")))}
            />
          </View>
        );
      })}
    </View>
  );
}

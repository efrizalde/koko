// The snoozed thread's strip above the composer (#47), the mobile
// counterpart of the desktop SnoozeStrip: the wake countdown, that sending
// cancels the reminder, Return now, and Change time (the same presets and
// custom time as the thread menu). It ticks while shown; the daemon wakes
// the thread on send, so the strip clears through the live thread update.
import { View, useWindowDimensions } from "react-native";
import { isSnoozed, snoozeStripText } from "../../../../packages/koko-client/src/snooze";
import type { Thread } from "../state/protocol";
import { refresh, threadMachine } from "../state/runtime";
import { MenuButton } from "../ui/ActionMenu";
import { failedToast } from "../ui/failedToast";
import { Icon, T, Tap } from "../ui/primitives";
import { maxScale, space, useTextScale, useTheme } from "../ui/theme";
import { useForegroundNow } from "../ui/useForegroundNow";
import { snoozeTextMinWidth } from "./snoozeBannerModel";
import { snoozeMenuItems, wakeThread } from "./threadActions";

export function SnoozeBanner({ thread }: { thread?: Thread | null }) {
  const { colors } = useTheme();
  const { fontScale } = useWindowDimensions();
  const { textScale } = useTextScale();
  const snoozed = !!thread && thread.status !== "archived" && !thread.moved && !thread.inbound && isSnoozed(thread);
  const now = useForegroundNow(snoozed ? 30_000 : null);
  if (!thread || !snoozed || !isSnoozed(thread, now)) return null;
  const reload = () => refresh(threadMachine(thread.id));
  const fail = (e: unknown) => failedToast(e, "change the snooze", { params: { thread_id: thread.id } });
  // The text carries the sending-cancels warning at its end, so it wraps
  // in full and never ellipsizes. When the row cannot give it its minimum
  // width beside both actions, the actions wrap below it instead, the
  // same wrap the compare and side chat bars use in this stack.
  const textMinWidth = snoozeTextMinWidth(Math.min(fontScale, maxScale("footnote")) * textScale);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.sm, minHeight: 44 }}>
      <Icon name="moon" color={colors.secondary} size={16} />
      <T variant="footnote" tone="secondary" style={{ flex: 1, minWidth: textMinWidth }} accessibilityLiveRegion="polite">
        {snoozeStripText(thread, now)}
      </T>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", marginStart: "auto", columnGap: space.sm, flexShrink: 1, maxWidth: "100%" }}>
        <Tap
          label="Return now, wake this thread"
          onPress={() => void wakeThread(thread).then(reload).catch(fail)}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.xs }}
        >
          <T variant="footnote" tone="accent">
            Return now
          </T>
        </Tap>
        <MenuButton label="Change snooze time" items={snoozeMenuItems(thread, reload, fail, { wake: false })}>
          <View style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.xs }}>
            <T variant="footnote" tone="accent">
              Change time
            </T>
          </View>
        </MenuButton>
      </View>
    </View>
  );
}

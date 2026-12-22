import { ScrollView, View } from "react-native";
import { Button, Icon, T, Tap } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";
import { KokoPal } from "../ui/KokoPal";

// Part of the activity FlatList. Leave 44 pt plus the list gap for the filter rail.
export function MinimaHome({ height, clearance, onShowThreads }: {
  height: number;
  clearance: number;
  onShowThreads: () => void;
}) {
  const { colors } = useTheme();
  const available = height - clearance;
  return (
    <View style={{ height: height + 44, paddingBottom: clearance + 44, alignItems: "center" }}>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.md }}>
        {available > 240 && <KokoPal mood="welcome" size={Math.min(112, available * 0.2)} />}
        {available > 108 && (
          <T variant="title" accessibilityRole="header" style={{ textAlign: "center" }}>What’s on your mind?</T>
        )}
      </View>
      <Tap label="Show threads" onPress={onShowThreads}
        style={{ minHeight: 56, alignItems: "center", gap: 4, justifyContent: "center" }}>
        <T variant="subhead" tone="secondary">Threads</T>
        <Icon name="chevron.down" color={colors.secondary} size={14} />
      </Tap>
    </View>
  );
}

export function MinimaConnection({ paired, reconnecting, bottom, onConnect }: {
  paired: boolean;
  reconnecting: boolean;
  bottom: number;
  onConnect: () => void;
}) {
  const waiting = paired && reconnecting;
  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        flexGrow: 1, alignItems: "center", justifyContent: "center",
        paddingHorizontal: space.lg, paddingTop: space.lg, paddingBottom: bottom + space.lg, gap: space.md,
      }}
    >
      <KokoPal mood={!paired ? "welcome" : waiting ? "pair" : "offline"} size={104} />
      <T accessibilityLiveRegion="polite" variant="title" style={{ textAlign: "center" }}>
        {!paired ? "Welcome to Koko" : waiting ? "Reconnecting…" : "Computer offline"}
      </T>
      <T tone="secondary" style={{ textAlign: "center", maxWidth: 300 }}>
        {!paired ? "Pair your computer to start your first thread."
          : waiting ? "Your threads will appear when the connection returns."
          : "Reconnect or choose another computer to see your threads."}
      </T>
      <View style={{ marginTop: space.sm }}>
        <Button capsule role="prominent" onPress={onConnect}>
          {paired ? "Open machines" : "Connect your computer"}
        </Button>
      </View>
    </ScrollView>
  );
}

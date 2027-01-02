import { ConnectedEntry, connectionRouter, useMachineAccess } from "../src/ui/ConnectionGate";
import { requiresConnection } from "../src/state/connectionGate";
import { router, Stack, usePathname } from "expo-router";
import { NavigationBar } from "expo-navigation-bar";
import * as SystemUI from "expo-system-ui";
import { Platform, useWindowDimensions, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { BlurTargetView } from "expo-blur";
import { MaterialProvider } from "../src/ui/useMaterial";
import { GlassTarget } from "../src/ui/ActivitySurface";
import { useEffect, useRef, type ReactNode } from "react";
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { boot } from "../src/state/runtime";
import { startTurnAnnouncer } from "../src/state/turnAnnounce";
import {
  CONVERSATION_MIN_WIDTH,
  hydrateLayout,
  useLayout,
  WIDE_MIN_WIDTH,
} from "../src/state/layout";
import { PANE } from "../src/components/liquid/motion";
import { Sidebar } from "../src/features/Sidebar";
import { BAR_PATHS, BottomBar } from "../src/features/BottomBar";
import { ThemeProvider, useTheme } from "../src/ui/theme";

import {
  AndroidHeader,
  androidScreenLayout,
} from "../src/ui/AndroidNavigation";
import { SendTransitionProvider } from "../src/components/liquid/SendTransition";
import { DialogHost } from "../src/ui/Alert";
import { sheetOptions } from "../src/ui/Sheet";
import { pushAnimation, pushDurationMs } from "../src/ui/pushModel";
import { ToastHost } from "../src/ui/Toast";
import { ShareImageHost } from "../src/features/shareImage";
import { PreviewRequests } from "../src/features/Preview";
import { startReceivedFiles, usePendingReceivedFile } from "../src/state/receivedFile";

// A file another app handed to Koko (#1675) opens its screen once;
// the screen itself attaches or cancels, nothing sends from here.
function ReceivedFileHost() {
  const pending = usePendingReceivedFile();
  const pathname = usePathname();
  const opened = useRef("");
  useEffect(() => {
    startReceivedFiles();
  }, []);
  useEffect(() => {
    if (!pending || opened.current === pending.uri) return;
    if (pathname === "/received-file") {
      opened.current = pending.uri;
      return;
    }
    opened.current = pending.uri;
    router.push("/received-file");
  }, [pending, pathname]);
  return null;
}

// A sheet opened from a deep link still needs a destination to dismiss to.
export const unstable_settings = { anchor: "index" };


// The split shell. To keep the sidebar collapse/reveal buttery, the detail is a
// FIXED-width layer that only ever slides (a transform) — never resizes — so the
// heavy conversation never re-runs Yoga mid-animation. The sidebar is an
// absolute layer that slides in from the left over the (empty) detail margin, and
// a drag handle on the seam resizes it. Below the split width, children render
// full-screen exactly as the phone stack does.
function Shell({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const {
    regular: splitLayout,
    sidebarOpen,
    sidebarWidth,
    setSidebarWidth,
    resizeMinWidth,
    resizeMaxWidth,
    resizeAdjustable,
  } = useLayout();
  const live = useMachineAccess();
  const regular = splitLayout && live;
  const { width: screenWidth } = useWindowDimensions();
  // In the phone stack the detail fills the screen; in the split it leaves room
  // for the rail. Either way the detail keeps the same tree slot, so the native
  // navigator never remounts when a window crosses the split width.
  const detailWidth = regular
    ? Math.max(CONVERSATION_MIN_WIDTH, screenWidth - sidebarWidth)
    : screenWidth;

  const split = useSharedValue(regular ? 1 : 0);
  const open = useSharedValue(regular && sidebarOpen ? 1 : 0);
  const liveWidth = useSharedValue(sidebarWidth);
  const startWidth = useSharedValue(sidebarWidth);
  useEffect(() => {
    split.value = withSpring(regular ? 1 : 0, PANE);
  }, [regular, split]);
  useEffect(() => {
    open.value = withSpring(regular && sidebarOpen ? 1 : 0, PANE);
  }, [regular, sidebarOpen, open]);
  useEffect(() => {
    liveWidth.value = withSpring(sidebarWidth, PANE);
  }, [sidebarWidth, liveWidth]);

  const sidebarStyle = useAnimatedStyle(() => ({
    width: liveWidth.value,
    transform: [{ translateX: (open.value - 1) * liveWidth.value }],
  }));
  // Compact: detail fills the screen (no shift). Split, closed: centered. Split,
  // open: sits just right of the sidebar.
  const detailStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: split.value * liveWidth.value * (0.5 + 0.5 * open.value) },
    ],
  }));
  const handleStyle = useAnimatedStyle(() => ({
    opacity: open.value,
    transform: [{ translateX: liveWidth.value * open.value }],
  }));

  const resize = Gesture.Pan()
    .activeOffsetX([-8, 8])
    .onStart(() => {
      startWidth.value = liveWidth.value;
    })
    .onUpdate((e) => {
      const raw = startWidth.value + e.translationX;
      // Rubber-band past the clamp so the edge resists instead of walling.
      // The clamp is the range that fits this window, so a drag can never
      // squeeze the conversation under its readable minimum.
      liveWidth.value =
        raw < resizeMinWidth
          ? resizeMinWidth - (resizeMinWidth - raw) * 0.2
          : raw > resizeMaxWidth
            ? resizeMaxWidth + (raw - resizeMaxWidth) * 0.2
            : raw;
    })
    .onEnd(() => {
      const w = Math.min(
        resizeMaxWidth,
        Math.max(resizeMinWidth, liveWidth.value),
      );
      liveWidth.value = withSpring(w, PANE);
      scheduleOnRN(setSidebarWidth, w);
    });

  return (
    <View
      style={{
        flex: 1,
        overflow: "hidden",
        backgroundColor: colors.background,
      }}
    >
      <Animated.View
        style={[
          {
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            width: detailWidth,
            backgroundColor: colors.background,
          },
          detailStyle,
        ]}
      >
        {children}
      </Animated.View>
      {regular && (
        <>
          <Animated.View
            style={[
              {
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 0,
                // The sidebar draws its own material.
                borderRightWidth: 0.5,
                borderColor: colors.line,
              },
              sidebarStyle,
            ]}
          >
            <Sidebar />
          </Animated.View>
          {resizeAdjustable && (
          <GestureDetector gesture={resize}>
            <Animated.View
              accessible={sidebarOpen}
              accessibilityRole="adjustable"
              accessibilityLabel="Resize sidebar"
              accessibilityValue={{ text: `${sidebarWidth} points` }}
              accessibilityActions={[
                { name: "increment", label: "Widen sidebar" },
                { name: "decrement", label: "Narrow sidebar" },
              ]}
              onAccessibilityAction={(event) => {
                const step = event.nativeEvent.actionName === "increment" ? 16 : -16;
                setSidebarWidth(
                  Math.min(resizeMaxWidth, Math.max(resizeMinWidth, sidebarWidth + step)),
                );
              }}
              pointerEvents={sidebarOpen ? "auto" : "none"}
              style={[
                { position: "absolute", top: 0, bottom: 0, left: -12, width: 24 },
                handleStyle,
              ]}
            >
              <View
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <View
                  style={{
                    width: 4,
                    height: 46,
                    borderRadius: 2,
                    backgroundColor: colors.line,
                  }}
                />
              </View>
            </Animated.View>
          </GestureDetector>
          )}
        </>
      )}
    </View>
  );
}

function screenLayout(props: Parameters<typeof androidScreenLayout>[0]) {
  const content = Platform.OS === "android" ? androidScreenLayout(props) : props.children;
  return requiresConnection(props.route.name, props.route.params)
    ? <ConnectedEntry>{content}</ConnectedEntry>
    : <>{content}</>;
}

function AppToasts() {
  const path = usePathname();
  const { regular } = useLayout();
  return <ToastHost aboveDock={!regular && BAR_PATHS.has(path)} />;
}

function Navigation() {
  const backdrop = useRef<View>(null);
  const { colors, dark } = useTheme();
  const reduced = useReducedMotion();
  const { width } = useWindowDimensions();
  // On tablet iOS centers a form sheet; a full-height detent fills the screen so
  // it reads as grounded rather than a card floating in the middle.
  const sheet = sheetOptions({
    detents: width >= WIDE_MIN_WIDTH ? [1] : [0.75, 1],
  });
  useEffect(() => {
    void boot();
    startTurnAnnouncer();
    hydrateLayout();
  }, []);
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(colors.background);
  }, [colors.background]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <StatusBar style={dark ? "light" : "dark"} />
      <NavigationBar style={dark ? "light" : "dark"} />
      <GlassTarget.Provider value={backdrop}>
      <BlurTargetView ref={backdrop} style={{ flex: 1 }}>
      <Shell>
      <Stack
        UNSTABLE_router={connectionRouter}
        screenLayout={screenLayout}
        screenOptions={{
          freezeOnBlur: true,
          headerShadowVisible: false,
          header:
            Platform.OS === "android"
              ? (props) => <AndroidHeader {...props} />
              : undefined,
          headerStyle: { backgroundColor: colors.background },
          headerTintColor: colors.ink,
          contentStyle: { backgroundColor: colors.background },
          headerBackButtonDisplayMode: "minimal",
          // Android pushes slide like iOS, with the covered page drifting
          // under a veil. Sheets and instant routes override this below.
          animation: pushAnimation(Platform.OS, reduced),
          ...(Platform.OS === "android"
            ? { animationDuration: pushDurationMs(reduced) }
            : {}),
        }}
      >
        <Stack.Screen name="menu" options={{ title: "Menu", animation: "fade" }} />
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="new-thread" options={({ route }) => ({
          headerShown: false,
          ...(route.params && "fromFeed" in route.params ? { animation: "none" as const } : {}),
        })} />
        <Stack.Screen name="prompt" options={{ headerShown: false, animation: "none" }} />
        <Stack.Screen
          name="library"
          options={{ animation: "fade", title: "Threads", headerLargeTitleEnabled: true }}
        />
        <Stack.Screen
          name="thread/[id]"
          options={({ route }) => {
            const params = route.params as { created?: string; fromFeed?: string } | undefined;
            // The send flight and the Android feed arrival already animate their content.
            const instant = params?.created === "1" || (Platform.OS === "android" && params?.fromFeed === "1");
            return { title: "", headerShown: false, ...(instant ? { animation: "none" as const } : {}) };
          }}
        />
        <Stack.Screen
          name="connect"
          options={{
            title: "Connect a computer",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="configure"
          options={{
            title: "Thread setup",
            ...sheet,
          }}
        />
        <Stack.Screen name="tasks" options={{ title: "Agents & processes" }} />
        <Stack.Screen name="agents" options={{ title: "Agents & processes", ...sheet }} />
        <Stack.Screen name="swarm" options={{ title: "Swarm", ...sheet }} />
        <Stack.Screen name="queued" options={{ title: "Queued messages", ...sheet }} />
        <Stack.Screen name="handoff" options={{ title: "Handoff", ...sheet }} />
        <Stack.Screen
          name="thread-picker"
          options={{
            title: "Reference conversation",
            ...sheet,
          }}
        />
        <Stack.Screen name="file" options={{ title: "File" }} />
        <Stack.Screen name="workspace" options={{ title: "Workspace" }} />
        <Stack.Screen name="pulls" options={{ animation: "fade", title: "Pull requests", headerLargeTitleEnabled: true }} />
        <Stack.Screen name="schedules" options={{ animation: "fade", title: "Schedules", headerLargeTitleEnabled: true }} />
        <Stack.Screen name="schedule-edit" options={{ title: "Schedule" }} />
        <Stack.Screen name="pals" options={{ animation: "fade", title: "Pals", headerLargeTitleEnabled: true }} />
        <Stack.Screen name="pal-create" options={{ title: "New Pal", ...sheet }} />
        <Stack.Screen name="pal" options={{ title: "" }} />
        <Stack.Screen name="pal-edit" options={{ title: "" }} />
        <Stack.Screen name="pal-model" options={{ title: "Model", ...sheet }} />
        <Stack.Screen name="pal-memory" options={{ title: "Memory" }} />
        <Stack.Screen name="memory-entry" options={{ title: "" }} />
        <Stack.Screen name="pull" options={{ title: "" }} />
        <Stack.Screen name="pull-review" options={{ title: "Review", ...sheet }} />
        <Stack.Screen name="pull-send" options={{ title: "Send to agent", ...sheet }} />
        <Stack.Screen name="preview" options={{ title: "Preview" }} />
        <Stack.Screen
          name="integrations"
          options={{ title: "Connectors and plugins" }}
        />
        <Stack.Screen name="artifact" options={{ title: "Artifact" }} />
        <Stack.Screen name="scan-pairing" options={{ title: "Scan QR code" }} />
        <Stack.Screen
          name="project-picker"
          options={{
            title: "Choose project",
            ...sheet,
          }}
        />
        <Stack.Screen name="add-project" options={{ title: "Add project" }} />
        <Stack.Screen name="project-folders" options={{ title: "Folders" }} />
        <Stack.Screen
          name="capabilities"
          options={{
            title: "Add to message",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="composer-options"
          options={{
            ...sheet,
          }}
        />
        <Stack.Screen name="settings-detail" options={{ animation: "fade", title: "Settings" }} />
        <Stack.Screen name="settings" options={{ animation: "fade", title: "Settings" }} />
        <Stack.Screen name="machines" options={{ title: "Machines" }} />
        <Stack.Screen name="machine/[id]" options={{ title: "Machine" }} />
        <Stack.Screen name="machine-rename" options={{ title: "Rename machine", ...sheet }} />
        <Stack.Screen name="thread-tags" options={{ title: "Tags", ...sheet }} />
        <Stack.Screen name="thread-goal" options={{ title: "Thread goal", ...sheet }} />
        <Stack.Screen name="network-check" options={{ title: "Check the network", ...sheet }} />
        <Stack.Screen name="fork-machine" options={{ title: "Fork to another machine", ...sheet }} />
        <Stack.Screen name="setup-project" options={{ title: "Set up project", ...sheet }} />
        <Stack.Screen name="settings-agent" options={{ title: "Agent" }} />
        <Stack.Screen name="settings-role" options={{ title: "Model", ...sheet }} />
        <Stack.Screen name="computer-note" options={{ title: "App note" }} />
        <Stack.Screen name="computer-live" options={{ title: "Live view" }} />
        <Stack.Screen name="agent-browser" options={{ title: "Agent browser" }} />
        <Stack.Screen name="app-updates" options={{ title: "App updates" }} />
        <Stack.Screen name="projects" options={{ animation: "fade", title: "Projects", headerLargeTitleEnabled: true }} />
        <Stack.Screen name="project" options={{ title: "Project" }} />
        <Stack.Screen name="spaces" options={{ title: "Spaces" }} />
        <Stack.Screen name="space-edit" options={{ title: "New space", ...sheet }} />
        <Stack.Screen
          name="notes"
          options={{ animation: "fade", title: "Notes", headerLargeTitleEnabled: true }}
        />
        <Stack.Screen name="note" options={{ title: "" }} />
        <Stack.Screen
          name="todo"
          options={{ animation: "fade", title: "Tasks", headerLargeTitleEnabled: true }}
        />
        <Stack.Screen name="todo-item" options={{ title: "" }} />
        <Stack.Screen
          name="todo-send"
          options={{
            title: "Send to agent",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="project-space"
          options={{
            title: "Project",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="coordinator-model"
          options={{
            title: "Model",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="note-move"
          options={{
            title: "Move note",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="quote-part"
          options={{
            title: "Quote part",
            ...sheet,
          }}
        />
        <Stack.Screen name="activity" options={{ animation: "fade", title: "Activity" }} />
        <Stack.Screen name="sessions" options={{ animation: "fade", title: "Resume a session" }} />
        <Stack.Screen name="received-file" options={{ title: "Attach file" }} />
        <Stack.Screen name="pair" options={{ headerShown: false }} />
        <Stack.Screen name="dev-kit" options={{ title: "Design kit" }} />
        <Stack.Screen name="dev-sheet" options={{ title: "Sheet", ...sheet }} />
      </Stack>
      </Shell>
      </BlurTargetView>
      <BottomBar />
      <DialogHost />
      </GlassTarget.Provider>
      <PreviewRequests />
      <ShareImageHost />
      <ReceivedFileHost />
      <AppToasts />

    </View>
  );
}
export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <ThemeProvider>
          <MaterialProvider>
            <SendTransitionProvider>
              <Navigation />
            </SendTransitionProvider>
          </MaterialProvider>
        </ThemeProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

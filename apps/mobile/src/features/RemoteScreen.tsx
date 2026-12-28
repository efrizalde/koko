// Another computer's screen on the phone: the picture and touches live in a page of their own (`remoteScreenPage.ts`),
// this draws the controls around it and passes the pictures in and the mouse and keys out.
import { getStringAsync, setStringAsync } from "expo-clipboard";
import { router, Stack, useIsFocused } from "expo-router";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, AppState, Keyboard, PixelRatio, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { specialKeys } from "../../../../packages/koko-client/src/screenLive";
import { ScreenLink, screenCaller, type ScreenLinkState } from "../../../../packages/koko-client/src/screenLink";
import type { MachineId, ScreenInput, ScreenModifier, ScreenPicture, ScreenQuality } from "../../../../packages/koko-client/src/types";
import { remoteScreenPage, type RemoteScreenMessage, type RemoteScreenMode } from "../lib/remoteScreenPage";
import { terminalEdit } from "../lib/terminalInput";
import { altKeyName, metaKeyName, screenRoom, typedOnScreen } from "../state/remoteScreenModel";
import { errorText, machineHub, problemFor } from "../state/runtime";
import { MenuButton, type MenuItem } from "../ui/ActionMenu";
import { haptics } from "../ui/haptics";
import { Button, Icon, IconButton, T, Tap } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { showToast } from "../ui/Toast";

/** Around the picture in both themes: a screen is seen best against black. */
const BACKDROP = "#0b0b0b";
/** Pictures given to the page and not drawn yet: with this many the next one waits. */
const MOST_UNDRAWN = 2;
const QUALITIES: { value: ScreenQuality; title: string }[] = [
  { value: "auto", title: "Automatic" },
  { value: "sharp", title: "Always sharp" },
  { value: "light", title: "Use less data" },
];
const MODES: { value: RemoteScreenMode; title: string; subtitle: string }[] = [
  { value: "touch", title: "Touch", subtitle: "Tap to click, swipe to scroll, hold to drag" },
  { value: "trackpad", title: "Trackpad", subtitle: "Move the pointer with a finger" },
  { value: "watch", title: "Only watch", subtitle: "Send nothing" },
];

/** Hands pictures to the page one after the other and knows how many it has not drawn yet. */
class PageFeed {
  private undrawn = 0;
  private waiting: (() => void) | null = null;
  private run: (script: string) => void;
  constructor(run: (script: string) => void) {
    this.run = run;
  }
  show(picture: ScreenPicture) {
    this.undrawn++;
    this.run(`window.koko.picture(${JSON.stringify(picture)})`);
  }
  drawn() {
    this.undrawn = Math.max(0, this.undrawn - 1);
    if (this.undrawn < MOST_UNDRAWN) this.go();
  }
  /** The page was loaded anew: what it had is gone. */
  reset() {
    this.undrawn = 0;
    this.go();
  }
  pace = () => (this.undrawn < MOST_UNDRAWN ? null : new Promise<void>((resolve) => { this.waiting = resolve; }));
  private go() {
    const next = this.waiting;
    this.waiting = null;
    next?.();
  }
}

export function RemoteScreen({ machineId, name }: { machineId: MachineId; name: string }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const web = useRef<WebView<unknown>>(null);
  const [{ link, page }] = useState(() => {
    const page = new PageFeed((script) => web.current?.injectJavaScript(`${script}; true;`));
    const link = new ScreenLink(screenCaller(() => machineHub().clientFor(machineId)), name, (picture) => page.show(picture), (error) => {
      const problem = problemFor(error, { action: `connect to ${name}`, machine: name });
      return { title: problem.title, hint: problem.body };
    });
    link.pace = page.pace;
    return { link, page };
  });
  const state = useSyncExternalStore(link.subscribe, link.state);
  const [ready, setReady] = useState(false);
  const window = useWindowDimensions();
  const landscape = window.width > window.height;
  const { height: keyboard, progress } = useReanimatedKeyboardAnimation();
  const lifted = useAnimatedStyle(() => ({ paddingBottom: Math.max(0, -keyboard.value - progress.value * insets.bottom) }));
  // The most room it had at this width: the keyboard covers part of it for a while, which is no reason for a new picture.
  const [view, setView] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);
  const [quality, setQuality] = useState<ScreenQuality>("auto");
  const [chosen, setChosen] = useState<RemoteScreenMode>("touch");
  const mode = state.phase === "live" && state.control ? chosen : "watch";
  const run = (script: string) => web.current?.injectJavaScript(`${script}; true;`);

  // The page first: a picture that comes before it would be lost.
  const started = useRef(false);
  const laidOut = view.width > 0 && view.height > 0;
  const room = laidOut ? screenRoom(view, PixelRatio.get(), zoom) : null;
  useEffect(() => {
    if (!room) return;
    link.look({ ...room, quality });
    if (!ready) return;
    if (!started.current) {
      started.current = true;
      link.start();
    }
  }, [link, ready, room?.width, room?.height, quality]);
  useEffect(() => () => link.close(), [link]);
  // Behind another page or in the background nobody sees the picture.
  const [active, setActive] = useState(AppState.currentState !== "background");
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => setActive(next !== "background"));
    return () => sub.remove();
  }, []);
  useEffect(() => link.hide(!active || !focused), [link, active, focused]);

  const display = state.displays.find((item) => item.id === state.display);
  const reach = display && state.size ? display.width / Math.max(1, state.size.width) : 1;
  useEffect(() => { if (ready) run(`window.koko.mode(${JSON.stringify(mode)})`); }, [ready, mode]);
  useEffect(() => { if (ready) run(`window.koko.reach(${Number(reach)})`); }, [ready, reach]);
  useEffect(() => {
    if (!ready || !state.pointer) return;
    const { x, y, shape } = state.pointer;
    run(`window.koko.pointer(${JSON.stringify({ x, y, shown: shape !== "hidden" && !state.covered })})`);
  }, [ready, state.pointer, state.covered]);
  useEffect(() => { if (ready && state.phase === "connecting") run("window.koko.clear()"); }, [ready, state.phase]);

  const onMessage = (data: string) => {
    let message: RemoteScreenMessage;
    try { message = JSON.parse(data) as RemoteScreenMessage; } catch { return; }
    if (message.type === "ready") {
      page.reset();
      // A page loaded again has lost the picture it had.
      if (started.current) link.refresh();
      setReady(true);
    } else if (message.type === "act") link.act(...(message.events as ScreenInput[]));
    else if (message.type === "drawn") page.drawn();
    else if (message.type === "zoom") setZoom(message.zoom);
    else if (message.type === "held") haptics.threshold();
  };

  return (
    <Animated.View style={[{ flex: 1, backgroundColor: BACKDROP }, lifted]}>
      <Stack.Screen options={{ title: name, headerShown: !landscape, gestureEnabled: false }} />
      <View style={{ flex: 1 }} onLayout={({ nativeEvent: { layout: { width, height } } }) => setView((now) => (now.width === width && now.height >= height ? now : { width, height }))}>
        <WebView<unknown>
          ref={web}
          source={{ html: remoteScreenPage, baseUrl: "about:blank" }}
          originWhitelist={["about:blank"]}
          onShouldStartLoadWithRequest={(request) => request.url === "about:blank"}
          onLoadStart={() => setReady(false)}
          onContentProcessDidTerminate={() => web.current?.reload()}
          onRenderProcessGone={() => web.current?.reload()}
          onMessage={(event) => onMessage(event.nativeEvent.data)}
          javaScriptEnabled
          scrollEnabled={false}
          bounces={false}
          overScrollMode="never"
          automaticallyAdjustContentInsets={false}
          accessibilityLabel={`The screen of ${name}`}
          style={{ backgroundColor: BACKDROP }}
        />
        {state.phase === "live" ? <Notes state={state} name={name} /> : <Waiting state={state} name={name} onAgain={() => link.start()} />}
      </View>
      {state.phase === "live" ? (
        <View style={{ backgroundColor: colors.surface, borderTopWidth: 0.5, borderColor: colors.line, paddingStart: insets.left, paddingEnd: insets.right }}>
          <Controls link={link} state={state} name={name} mode={mode} quality={quality} onMode={setChosen} onQuality={setQuality} />
        </View>
      ) : null}
    </Animated.View>
  );
}

/** Before the first picture and after the last. */
function Waiting({ state, name, onAgain }: { state: ScreenLinkState; name: string; onAgain: () => void }) {
  const { colors } = useTheme();
  const { over } = state;
  const title = over ? over.title : state.phase === "asking" ? `Waiting for someone at ${name}` : `Connecting to ${name}…`;
  const hint = over ? over.hint : state.phase === "asking" ? "Koko is asking there whether you may connect. It closes by itself after a minute." : null;
  return (
    <View style={{ position: "absolute", inset: 0, alignItems: "center", justifyContent: "center", padding: space.xl, backgroundColor: over ? "rgba(11,11,11,0.72)" : BACKDROP }}>
      <View accessibilityLiveRegion="polite" style={{ width: "100%", maxWidth: 420, gap: space.lg, padding: space.xl, borderRadius: radius.lg, alignItems: "center", backgroundColor: colors.surface }}>
        {over ? null : <ActivityIndicator color={colors.accent} />}
        <View style={{ gap: space.xs, alignItems: "center" }}>
          <T variant="headline" accessibilityRole="header" style={{ textAlign: "center" }}>{title}</T>
          {hint ? <T variant="subhead" tone="secondary" style={{ textAlign: "center" }}>{hint}</T> : null}
        </View>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button size="medium" role="plain" onPress={() => router.back()}>{over ? "Close" : "Cancel"}</Button>
          {over?.again ? <Button size="medium" onPress={onAgain}>Connect again</Button> : null}
        </View>
      </View>
    </View>
  );
}

/** One line over the picture for what is wrong right now. */
function Notes({ state, name }: { state: ScreenLinkState; name: string }) {
  const text = state.trouble ? `Reconnecting to ${name}…`
    : state.covered ? `${name} is showing its lock screen or a permission question. Koko can't see or answer those.`
    : state.note ? sentence(state.note)
    : state.size ? null : "Waiting for the first picture…";
  if (!text) return null;
  return (
    <View pointerEvents="none" style={{ position: "absolute", left: space.lg, right: space.lg, bottom: space.lg, alignItems: "center" }}>
      <View accessibilityLiveRegion="polite" style={{ paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.lg, backgroundColor: "rgba(20,20,20,0.92)", borderWidth: 0.5, borderColor: "rgba(255,255,255,0.2)" }}>
        <T variant="footnote" style={{ color: "#FFFFFF", textAlign: "center" }}>{text}</T>
      </View>
    </View>
  );
}
const sentence = (text: string) => {
  const upper = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?…]$/.test(upper) ? upper : `${upper}.`;
};

function Controls({ link, state, name, mode, quality, onMode, onQuality }: {
  link: ScreenLink;
  state: ScreenLinkState;
  name: string;
  mode: RemoteScreenMode;
  quality: ScreenQuality;
  onMode: (mode: RemoteScreenMode) => void;
  onQuality: (quality: ScreenQuality) => void;
}) {
  const insets = useSafeAreaInsets();
  const input = useRef<TextInput>(null);
  const typed = useRef("");
  const [keyboard, setKeyboard] = useState(false);
  const [held, setHeld] = useState<ScreenModifier[]>([]);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", () => setKeyboard(true));
    const hide = Keyboard.addListener("keyboardDidHide", () => setKeyboard(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const driving = mode !== "watch";
  useEffect(() => {
    if (!driving) {
      input.current?.blur();
      setHeld([]);
    }
  }, [driving]);
  const send = (data: string) => {
    const events = typedOnScreen(data, held);
    if (!events.length) return;
    link.act(...events);
    if (held.length) setHeld([]);
  };
  const press = (key: string) => {
    link.act({ type: "key", key, ...(held.length ? { modifiers: held } : {}) });
    if (held.length) setHeld([]);
  };
  const toggle = (modifier: ScreenModifier) => setHeld((now) => (now.includes(modifier) ? now.filter((item) => item !== modifier) : [...now, modifier]));

  const paste = async () => {
    try {
      const text = await getStringAsync();
      if (text) await link.paste(text);
      else showToast("There is no text on this phone's clipboard");
    } catch (error) { showToast(errorText(error, `paste on ${name}`)); }
  };
  const copy = async () => {
    try {
      const text = await link.copied();
      if (!text) return showToast(`There is no text on the clipboard of ${name}`);
      await setStringAsync(text);
      showToast("Copied to this phone");
    } catch (error) { showToast(errorText(error, `copy from ${name}`)); }
  };

  const modes: MenuItem[] = MODES.map((item) => ({ title: item.title, subtitle: item.subtitle, checked: item.value === mode, onPress: () => onMode(item.value) }));
  const keys = useMemo<MenuItem[]>(() => specialKeys(state.platform).map((special) => ({
    title: special.label,
    onPress: () => link.act({ type: "key", key: special.key, ...(special.modifiers ? { modifiers: special.modifiers } : {}) }),
  })), [link, state.platform]);
  // One menu for the rest: a word for each is wider than a phone, and the last would start out of sight.
  const more: MenuItem[] = [
    ...(driving
      ? [{
          title: "Clipboard", inline: true,
          children: [
            { title: `Paste on ${name}`, onPress: () => void paste() },
            { title: `Copy from ${name}`, onPress: () => void copy() },
          ],
        }]
      : []),
    ...(state.displays.length > 1
      ? [{
          title: "Display", inline: true,
          children: state.displays.map((item) => ({ title: item.name, subtitle: `${item.width} × ${item.height}`, checked: item.id === state.display, onPress: () => link.look({ display: item.id }) })),
        }]
      : []),
    { title: "Picture", inline: true, children: QUALITIES.map((item) => ({ title: item.title, checked: item.value === quality, onPress: () => onQuality(item.value) })) },
  ];

  return (
    <View style={{ paddingBottom: insets.bottom }}>
      {driving && keyboard ? (
        <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: space.sm, gap: space.xs }}>
          <Key label="Escape" onPress={() => press("escape")}>esc</Key>
          <Key label="Tab" onPress={() => press("tab")}>tab</Key>
          <Key label="Control" selected={held.includes("ctrl")} onPress={() => toggle("ctrl")}>ctrl</Key>
          <Key label={state.platform === "macos" ? "Option" : "Alt"} selected={held.includes("alt")} onPress={() => toggle("alt")}>{altKeyName(state.platform)}</Key>
          <Key label="Shift" selected={held.includes("shift")} onPress={() => toggle("shift")}>shift</Key>
          <Key label={state.platform === "macos" ? "Command" : state.platform === "windows" ? "Windows key" : "Super"} selected={held.includes("meta")} onPress={() => toggle("meta")}>{metaKeyName(state.platform)}</Key>
          <Key label="Left arrow" onPress={() => press("left")}>←</Key>
          <Key label="Down arrow" onPress={() => press("down")}>↓</Key>
          <Key label="Up arrow" onPress={() => press("up")}>↑</Key>
          <Key label="Right arrow" onPress={() => press("right")}>→</Key>
          <Key label="Delete" onPress={() => press("delete")}>del</Key>
        </ScrollView>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.xs }}>
        <IconButton name="xmark" label="Disconnect" onPress={() => router.back()} />
        <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} style={{ flex: 1 }} contentContainerStyle={{ alignItems: "center", flexGrow: 1, justifyContent: "center" }}>
          {state.control ? <Choice label={`Your finger: ${MODES.find((item) => item.value === mode)?.title}`} items={modes}>{MODES.find((item) => item.value === mode)!.title}</Choice> : <T variant="footnote" tone="secondary">Watching only</T>}
          {driving ? <Choice label="Special keys" items={keys}>Keys</Choice> : null}
          <MenuButton label={driving ? "Clipboard, display and picture" : "Display and picture"} items={more} />
        </ScrollView>
        {driving ? (
          <View>
            <TextInput
              ref={input}
              accessibilityLabel={`Type on ${name}`}
              underlineColorAndroid="transparent"
              defaultValue=""
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              textContentType="none"
              spellCheck={false}
              smartInsertDelete={false}
              caretHidden
              contextMenuHidden
              submitBehavior="submit"
              onChangeText={(text) => {
                const data = terminalEdit(typed.current, text);
                typed.current = text;
                send(data);
              }}
              onKeyPress={(event) => {
                if (event.nativeEvent.key === "Backspace" && !typed.current) press("backspace");
              }}
              onSubmitEditing={() => {
                press("enter");
                typed.current = "";
                input.current?.clear();
              }}
              style={{ position: "absolute", width: 44, height: 44, color: "transparent", fontSize: 1 }}
            />
            <IconButton
              name={keyboard ? "keyboard.chevron.compact.down" : "keyboard"}
              label={keyboard ? "Hide keyboard" : "Show keyboard"}
              onPress={() => {
                if (keyboard) {
                  input.current?.blur();
                  Keyboard.dismiss();
                } else input.current?.focus();
              }}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function Choice({ label, items, children }: { label: string; items: readonly MenuItem[]; children: string }) {
  const { colors } = useTheme();
  return (
    <MenuButton items={items} label={label} radius={radius.full}>
      <View style={{ minHeight: 44, paddingHorizontal: space.md, flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <T variant="label">{children}</T>
        <Icon name="chevron.down" size={12} color={colors.secondary} />
      </View>
    </MenuButton>
  );
}

function Key({ label, selected, onPress, children }: { label: string; selected?: boolean; onPress: () => void; children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <Tap label={label} selected={selected} onPress={onPress} style={{ minWidth: 44, minHeight: 40, paddingHorizontal: space.sm, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: selected ? colors.accentSoft : undefined }}>
      <T variant="code" tone={selected ? "accent" : "ink"}>{children}</T>
    </Tap>
  );
}

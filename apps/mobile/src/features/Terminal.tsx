import { useCallback, useEffect, useRef, useState } from "react";
import { router } from "expo-router";
import { Keyboard, Linking, ScrollView, TextInput, View } from "react-native";
import { connectorLoginOutput } from "../../../../packages/koko-client/src/connectorLogin";
import { serializeTerminalExplain } from "../../../../packages/koko-client/src/quoteText";
import { findSecret } from "../../../../packages/koko-client/src/secretCatcher";
import { seedComposerText } from "../state/draft";
import { count } from "../state/format";
import { showToast } from "../ui/Toast";
import { Alert } from "../ui/Alert";
import { WebView } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../ui/theme";
import { terminalEdit } from "../lib/terminalInput";
import { isTerminalQueryReply } from "../lib/terminalReply";
import terminalHtml from "../generated/terminal.json";
import {
  type TerminalInfo,
  type TerminalOutputNotification,
} from "../state/protocol";
import { errorText, rpc, threadMachine, useThreadConnection } from "../state/runtime";
import { useProviders } from "../state/machineProviders";
import { ownerClient } from "../state/machineRequests";
import {
  Button,
  ErrorBanner,
  Field,
  Icon,
  IconButton,
  T,
  Tap,
  styles,
} from "../ui/primitives";
import { MenuButton, type MenuItem } from "../ui/ActionMenu";
import { ProviderMark } from "../ui/ProviderMark";
import { SearchField } from "../ui/Search";
import { radius, space } from "../ui/theme";
import { selectableProviders } from "../../../../packages/koko-client/src/unifiedProviders";

function base64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}
export function Terminal({ threadId, initialTerminalId, connectorLogin = false, embedded = false }: { threadId: string; initialTerminalId?: string; connectorLogin?: boolean; embedded?: boolean }) {
  // The thread's own machine runs its terminals: list, subscribe, keystrokes and resizes all go there (#245).
  const connection = useThreadConnection(threadId);
  const online = connection.open;
  const providers = useProviders(connection.remote && connection.machineId ? { machineId: connection.machineId, reachable: online } : undefined);
  const [terminals, setTerminals] = useState<TerminalInfo[]>([]);
  const [selected, setSelected] = useState(initialTerminalId ?? "");
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [redirect, setRedirect] = useState("");
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const [keyboard, setKeyboard] = useState(false);
  const [control, setControl] = useState(false);
  const controlRef = useRef(false);
  controlRef.current = control;
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", () =>
      setKeyboard(true),
    );
    const hide = Keyboard.addListener("keyboardDidHide", () =>
      setKeyboard(false),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState({ index: 0, total: 0 });
  // Agent CLIs installed on the computer open as their own terminal tab (desktop parity).
  const clis = selectableProviders(providers).filter((p) => p.available && p.binary_path);
  const launchItems: MenuItem[] = [
    { title: "Shell", icon: "terminal", onPress: () => void create() },
    ...clis.map((p) => ({
      title: p.display_name,
      subtitle: "Agent CLI",
      icon: "sparkle" as const,
      onPress: () => void create([p.binary_path!]),
    })),
  ];
  const find = (text: string, step: number) =>
    web.current?.injectJavaScript(`window.findInTerminal(${JSON.stringify(text)}, ${step}); true;`);
  const endSearch = () => {
    setSearching(false);
    setQuery("");
    setHit({ index: 0, total: 0 });
    find("", 0);
  };
  const web = useRef<WebView<unknown>>(null);
  const input = useRef<TextInput>(null);
  const inputQueue = useRef<Promise<unknown>>(Promise.resolve());
  const keyboardTextRef = useRef("");
  const selectedRef = useRef("");
  selectedRef.current = selected;
  const reload = useCallback(async () => {
    const r = await rpc("terminals.list", { thread_id: threadId });
    setError("");
    setTerminals(r.terminals);
    setSelected((s) =>
      r.terminals.some((t) => t.id === s) ? s : (r.terminals[0]?.id ?? ""),
    );
  }, [threadId]);
  useEffect(() => {
    void reload().catch((e) => setError(errorText(e, "open the terminal")));
  }, [reload, online]);
  useEffect(() => {
    if (!selected || !ready || !online) return;
    const client = ownerClient({ threadId });
    if (!client) return;
    let alive = true;
    // The daemon sends the replay before the subscribe call settles and live
    // output after it, so output seen while attaching is scrollback.
    let replaying = true;
    let attach = 0;
    web.current?.injectJavaScript("window.resetTerminal(); true;");
    const loginOutput = connectorLogin && selected === initialTerminalId ? connectorLoginOutput() : null;
    const off = client.onNotification("terminal.output", (raw) => {
      const event = raw as TerminalOutputNotification;
      if (alive && event.terminal_id === selected) {
        web.current?.injectJavaScript(
          `window.writeOutput(${JSON.stringify(event.data)}, ${replaying}); true;`,
        );
        const url = loginOutput?.(event.data);
        if (url) setLoginUrl(url);
      }
    });
    const exit = client.onNotification("terminal.exited", () => {
      if (alive) void reload().catch((e) => setError(errorText(e, "refresh the terminals")));
    });
    const subscribe = () => {
      const generation = ++attach;
      replaying = true;
      return client
        .call("terminals.subscribe", { terminal_id: selected, replay: true })
        .catch((e) => {
          if (alive) setError(errorText(e, "attach to the terminal"));
        })
        .finally(() => {
          if (generation === attach) replaying = false;
        });
    };
    // The daemon dropped output this client could not keep up with: redraw from the replay.
    const lagged = client.onNotification("terminal.lagged", (raw) => {
      if (!alive || (raw as { terminal_id?: string }).terminal_id !== selected) return;
      web.current?.injectJavaScript("window.resetTerminal(); true;");
      void subscribe();
    });
    void subscribe();
    return () => {
      alive = false;
      off();
      exit();
      lagged();
      void client
        .call("terminals.unsubscribe", { terminal_id: selected })
        .catch(() => {});
    };
  }, [selected, ready, online, threadId, reload, connectorLogin, initialTerminalId]);
  useEffect(() => {
    if (ready)
      web.current?.injectJavaScript(
        `window.setTerminalTheme(${JSON.stringify({ background: colors.background, foreground: colors.ink, cursor: colors.accent, selectionBackground: dark ? "#355373" : "#BBD8F9", dark })}); true;`,
      );
  }, [ready, colors, dark]);
  useEffect(() => {
    setControl(false);
    setSearching(false);
    setQuery("");
    setHit({ index: 0, total: 0 });
  }, [selected]);
  async function create(command?: string[]) {
    setBusy(true);
    setError("");
    try {
      const terminal = await rpc("terminals.create", {
        thread_id: threadId,
        cols: 48,
        rows: 24,
        ...(command ? { command } : {}),
      });
      await reload();
      setSelected(terminal.id);
    } catch (e) {
      setError(errorText(e, "open a terminal"));
    } finally {
      setBusy(false);
    }
  }
  async function send(text: string) {
    if (!selected) return;
    if (controlRef.current && text.length === 1) {
      const code = text.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) text = String.fromCharCode(code - 64);
      else if (text === " ") text = "\x00";
      else if (text === "?") text = "\x7f";
      controlRef.current = false;
      setControl(false);
    }
    const client = ownerClient({ threadId });
    if (!client) return;
    const terminalId = selected;
    // The daemon dispatches RPCs concurrently. Keep keystrokes in their original
    // order, including control keys, even when a preceding write awaits the PTY.
    const data = base64(text);
    const write = inputQueue.current
      .catch(() => {})
      .then(() =>
        client.call("terminals.input", { terminal_id: terminalId, data }),
      );
    inputQueue.current = write;
    try {
      await write;
      return true;
    } catch (e) {
      setError(errorText(e, "type in the terminal"));
      return false;
    }
  }
  async function completeLogin() {
    setBusy(true);
    try { if (await send(redirect.trim() + "\r")) setRedirect(""); }
    finally { setBusy(false); }
  }


  // Explain this output (#104): the bridge answers with the selection, or the
  // visible screen when nothing is selected. The ask lands in this thread's
  // draft for review; nothing sends and nothing runs. A selection that looks
  // like it holds a secret is held first, like the desktop.
  async function stageExplain(text: string, total: number) {
    const terminal = terminals.find((item) => item.id === selected);
    let command: string | undefined, exitCode: number | null | undefined, cwd = terminal?.cwd ?? "";
    try {
      const history = await rpc("terminals.history.list", { thread_id: threadId, failures_only: false, limit: 100 });
      const latest = history.entries.find((entry) => entry.terminal_id === selected);
      if (latest) { command = latest.display_command; exitCode = latest.exit_code; cwd = latest.cwd || cwd; }
    } catch { /* history is context, not a requirement */ }
    const ask = serializeTerminalExplain({ cwd, command, exitCode }, text, total);
    if (!ask) { showToast("Nothing to explain yet"); return; }
    seedComposerText(threadId, ask.text);
    showToast(ask.omittedChars > 0
      ? `Explain added to the draft, truncated, ${count(ask.omittedChars, "character")} omitted`
      : "Explain added to the draft, review and send when ready");
    if (!embedded) router.dismissTo({ pathname: "/thread/[id]", params: { id: threadId } });
  }
  function explain(text: string, total: number) {
    if (!text.trim()) { showToast("Nothing to explain yet"); return; }
    const secret = findSecret(text);
    if (secret) {
      const held = secret.provider === "a key" || secret.provider === "a private key" || secret.provider === "a JWT" || secret.provider === "a service URL"
        ? secret.provider : `a ${secret.provider} key`;
      Alert.alert(
        `This looks like it contains ${held}`,
        "It has not been added to the draft or sent anywhere.",
        [
          { text: "Cancel", style: "cancel" },
          { text: "Add to draft anyway", onPress: () => void stageExplain(text, total) },
        ],
      );
      return;
    }
    void stageExplain(text, total);
  }
  function close() {
    Alert.alert(
      "Close this terminal?",
      "The shell and processes running in it will stop.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Close terminal",
          style: "destructive",
          onPress: () => {
            void rpc("terminals.close", { terminal_id: selected }, threadMachine(threadId))
              .then(reload)
              .catch((e) => setError(errorText(e, "close the terminal")));
          },
        },
      ],
    );
  }
  return (
    <View style={{ flex: 1, gap: 4 }}>
      {!!error && (
        <View style={{ paddingHorizontal: space.lg }}>
          <ErrorBanner error={error} onRetry={() => void reload().catch((e) => setError(errorText(e, "reload the terminals")))} />
        </View>
      )}
      {connectorLogin && selected === initialTerminalId && <View style={{ paddingHorizontal: 16, gap: 8 }}>
        {loginUrl && <Button onPress={() => void Linking.openURL(loginUrl).catch(e => setError(errorText(e, "open the sign-in page")))}>Sign in on {new URL(loginUrl).hostname}</Button>}
        <T variant="footnote" tone="secondary">After signing in, paste the full redirect URL when Claude asks for it.</T>
        <Field label="Sign-in redirect URL" hideLabel secureTextEntry autoCapitalize="none" autoCorrect={false} value={redirect} onChangeText={setRedirect} placeholder="Paste the redirect URL" />
        <Button busy={busy} disabled={!ready || !redirect.trim() || !online} onPress={() => void completeLogin()}>Complete sign-in</Button>
      </View>}
      {terminals.length > 0 && (
        <View style={[styles.spread, { gap: space.xs, paddingStart: space.lg, paddingEnd: space.xs }]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: space.xs }}
            keyboardShouldPersistTaps="always"
          >
            {terminals.map((t) => (
              <Tap
                key={t.id}
                label={`${t.title || "Shell"}${t.alive ? "" : ", exited"}`}
                selected={t.id === selected}
                feedback="highlight"
                onPress={() => setSelected(t.id)}
                style={{
                  paddingHorizontal: space.md,
                  borderRadius: radius.full,
                  backgroundColor: selected === t.id ? colors.raised : "transparent",
                }}
              >
                <T variant="code" tone={selected === t.id ? "ink" : "secondary"} numberOfLines={1}>
                  {t.title || "Shell"}
                  {!t.alive ? " · Exited" : ""}
                </T>
              </Tap>
            ))}
          </ScrollView>
          {!!selected && (
            <IconButton
              name="magnifyingglass"
              label={searching ? "Hide search" : "Search scrollback"}
              onPress={() => (searching ? endSearch() : setSearching(true))}
            />
          )}
          <MenuButton icon="rectangle.stack.badge.plus" label="New terminal" title="Open in a new tab" items={launchItems} disabled={busy || !online} />
          {!!selected && <IconButton name="xmark" label="Close terminal" onPress={close} />}
        </View>
      )}
      {searching && !!selected && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingStart: space.lg, paddingEnd: space.xs }}>
          <View style={{ flex: 1 }}>
            <SearchField
              placeholder="Search scrollback"
              value={query}
              autoFocus
              onChangeText={(text) => {
                setQuery(text);
                find(text, 0);
              }}
              onSubmit={() => find(query, -1)}
            />
          </View>
          <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"], minWidth: 44, textAlign: "center" }}>
            {query ? (hit.total ? `${hit.index} of ${hit.total}` : "None") : ""}
          </T>
          <IconButton name="chevron.up.circle" label="Previous match" disabled={!hit.total} onPress={() => find(query, -1)} />
          <IconButton name="chevron.down.circle" label="Next match" disabled={!hit.total} onPress={() => find(query, 1)} />
        </View>
      )}
      {!selected ? (
        <ScrollView
          contentContainerStyle={{ paddingHorizontal: space.xl, paddingTop: 40, paddingBottom: space["2xl"] }}
        >
          <View style={{ width: "100%", maxWidth: 480, alignSelf: "center", alignItems: "center", gap: space.sm }}>
            <Icon name="terminal" size={34} color={colors.muted} />
            <T variant="headline" accessibilityRole="header" style={{ textAlign: "center", marginTop: space.xs }}>
              No terminal open
            </T>
            <T variant="subhead" tone="secondary" style={{ textAlign: "center", maxWidth: 300 }}>
              Run commands or an agent CLI in this thread’s workspace.
            </T>
            <View style={{ marginTop: space.md, flexDirection: "row", gap: space.sm }}>
              <Button busy={busy} disabled={!online} size="medium" onPress={() => void create()}>
                Open terminal
              </Button>
              {clis.length > 0 && (
                <MenuButton items={launchItems.slice(1)} title="Agent CLIs on your computer" label="Open an agent CLI" radius={radius.full} disabled={!online}>
                  <View style={{ minHeight: 36, paddingHorizontal: space.md, flexDirection: "row", alignItems: "center", gap: space.xs }}>
                    <T variant="label" tone="accent">Agent CLI</T>
                    <Icon name="chevron.down" size={13} color={colors.accent} />
                  </View>
                </MenuButton>
              )}
            </View>
          </View>
        </ScrollView>
      ) : (
        <>
          <View
            style={{
              flex: 1,
              minHeight: 80,
              overflow: "hidden",
              backgroundColor: colors.background,
            }}
          >
            <WebView<unknown>
              ref={web}
              source={{ html: terminalHtml, baseUrl: "about:blank" }}
              originWhitelist={["about:blank"]}
              onShouldStartLoadWithRequest={(request) =>
                request.url === "about:blank"
              }
              onLoadStart={() => setReady(false)}
              javaScriptEnabled
              keyboardDisplayRequiresUserAction={false}
              hideKeyboardAccessoryView
              automaticallyAdjustContentInsets={false}
              scrollEnabled={false}
              style={{ backgroundColor: colors.background }}
              onMessage={(event) => {
                try {
                  const message = JSON.parse(event.nativeEvent.data) as {
                    type: string;
                    data?: string;
                    replay?: boolean;
                    cols?: number;
                    rows?: number;
                    index?: number;
                    total?: number;
                  };
                  if (message.type === "ready") setReady(true);
                  if (message.type === "search")
                    setHit({ index: Number(message.index) || 0, total: Number(message.total) || 0 });
                  if (message.type === "focus") input.current?.focus();
                  if (message.type === "explain" && typeof message.data === "string")
                    explain(message.data, Number(message.total) || message.data.trim().length);
                  // A reply to a query inside replayed scrollback is stale
                  // input for whatever is running now, so it never sends.
                  if (
                    message.type === "input" &&
                    typeof message.data === "string" &&
                    !(message.replay && isTerminalQueryReply(message.data))
                  )
                    void send(message.data);
                  if (
                    (message.type === "resize" || message.type === "ready") &&
                    selectedRef.current &&
                    Number.isInteger(message.cols) &&
                    Number.isInteger(message.rows)
                  )
                    void rpc("terminals.resize", {
                      terminal_id: selectedRef.current,
                      cols: message.cols!,
                      rows: message.rows!,
                    }, threadMachine(threadId)).catch((e) => setError(errorText(e, "resize the terminal")));
                } catch {
                  setError(
                    "Terminal display could not process an update. Reopen this workspace.",
                  );
                }
              }}
            />
          </View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 12,
              paddingTop: 8,
              paddingBottom:
                keyboard || embedded ? 8 : Math.max(12, insets.bottom),
            }}
          >
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="always"
              contentContainerStyle={{ gap: 8 }}
              style={{ flex: 1 }}
            >
              <View
                style={{
                  flexDirection: "row",
                  backgroundColor: colors.raised,
                  borderRadius: radius.full,
                }}
              >
                <Tap
                  label="Escape"
                  onPress={() => void send("\x1b")}
                  style={{ width: 44, alignItems: "center" }}
                >
                  <T variant="code">esc</T>
                </Tap>
                <Tap
                  label="Control modifier"
                  selected={control}
                  onPress={() => setControl(!control)}
                  style={{
                    width: 48,
                    alignItems: "center",
                    borderRadius: radius.full,
                    backgroundColor: control ? colors.accentSoft : undefined,
                  }}
                >
                  <T variant="code" tone={control ? "accent" : "ink"}>
                    ctrl
                  </T>
                </Tap>
                <Tap
                  label="Tab"
                  onPress={() => void send("\t")}
                  style={{ width: 44, alignItems: "center" }}
                >
                  <T variant="code">tab</T>
                </Tap>
              </View>
              <View
                style={{
                  flexDirection: "row",
                  backgroundColor: colors.raised,
                  borderRadius: radius.full,
                }}
              >
                {["~", "|", "/", "-"].map((value) => (
                  <Tap
                    key={value}
                    label={`Type ${value}`}
                    onPress={() => void send(value)}
                    style={{ width: 44, alignItems: "center" }}
                  >
                    <T variant="mono">{value}</T>
                  </Tap>
                ))}
              </View>
              <View
                style={{
                  flexDirection: "row",
                  backgroundColor: colors.raised,
                  borderRadius: radius.full,
                }}
              >
                {[
                  ["←", "Left arrow", "\x1b[D"],
                  ["↓", "Down arrow", "\x1b[B"],
                  ["↑", "Up arrow", "\x1b[A"],
                  ["→", "Right arrow", "\x1b[C"],
                ].map(([glyph, label, value]) => (
                  <Tap
                    key={label}
                    label={label!}
                    onPress={() => void send(value!)}
                    style={{ width: 44, alignItems: "center" }}
                  >
                    <T>{glyph}</T>
                  </Tap>
                ))}
              </View>
            </ScrollView>
            <View style={{ backgroundColor: colors.raised, borderRadius: radius.full }}>
              <Tap
                label="Explain this terminal output"
                hint="Adds the selection, or the visible screen, to the draft for review"
                disabled={!ready}
                onPress={() => web.current?.injectJavaScript("window.requestExplain(); true;")}
                style={{ paddingHorizontal: 14 }}
              >
                <T variant="label">Explain</T>
              </Tap>
            </View>
            <View style={{ backgroundColor: colors.raised, borderRadius: radius.full }}>
              <TextInput
                underlineColorAndroid="transparent"
                ref={input}
                accessibilityLabel="Terminal keyboard input"
                defaultValue=""
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                smartInsertDelete={false}
                caretHidden
                contextMenuHidden
                submitBehavior="submit"
                onChangeText={(text) => {
                  const previous = keyboardTextRef.current;
                  const data = terminalEdit(previous, text);
                  keyboardTextRef.current = text;
                  if (data) void send(data);
                }}
                onKeyPress={(event) => {
                  if (
                    event.nativeEvent.key === "Backspace" &&
                    !keyboardTextRef.current
                  )
                    void send("\x7f");
                }}
                onSubmitEditing={() => {
                  void send("\r");
                  keyboardTextRef.current = "";
                  input.current?.clear();
                }}
                style={{
                  position: "absolute",
                  width: 44,
                  height: 44,
                  color: "transparent",
                  fontSize: 1,
                }}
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
          </View>
        </>
      )}
    </View>
  );
}

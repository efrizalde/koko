// The browser an agent has open in a thread: watch the page, take control of it, or stop the agent using it.
import { Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useRef, useState } from "react";
import { Linking, Platform, View, useWindowDimensions, type TextInput } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { browserOpen, browserStatusLine } from "../../../packages/koko-client/src/browserLive";
import { shortAddress } from "../../../packages/koko-client/src/browserTools";
import { AgentBrowserPage } from "../src/features/AgentBrowserPage";
import { openAgentBrowserLink } from "../src/features/agentBrowserLinkOpen";
import { copyLinkWithToast } from "../src/features/copyLink";
import { browserCommand, browserHands, onBrowserInputFailed, useBrowserView, useFollowBrowser } from "../src/state/agentBrowser";
import type { BrowserCommand, BrowserView } from "../src/state/protocol";
import { useApp, useThreadLive } from "../src/state/runtime";
import { HeaderActions, type MenuItem } from "../src/ui/ActionMenu";
import { failedToast } from "../src/ui/failedToast";
import { Button, Empty, Field, IconButton, T } from "../src/ui/primitives";
import { gutter, radius, space, useTheme } from "../src/ui/theme";
import { showToast } from "../src/ui/Toast";

const DOING: Partial<Record<BrowserCommand["type"], string>> = {
  take: "take control of the browser",
  release: "hand the browser back",
  stop: "stop the browser",
  close: "close the browser",
  go: "open that address",
  dialog: "answer the page",
};

export default function AgentBrowserScreen() {
  const { threadId = "" } = useLocalSearchParams<{ threadId: string }>();
  const app = useApp();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const live = useThreadLive(threadId);
  const view = useBrowserView(threadId);
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const open = browserOpen(view);
  // With no page there is nothing to size, so the feed is followed here until one shows up.
  useFollowBrowser(threadId, focused && live && !open, 0);
  useEffect(
    () =>
      onBrowserInputFailed((id, message) => {
        if (id === threadId) showToast(message);
      }),
    [threadId],
  );
  const status = app.threads.find((item) => item.id === threadId)?.status;
  const working = status === "running" || status === "awaiting-approval";
  const run = (command: BrowserCommand): Promise<boolean> =>
    browserCommand(threadId, command).then(
      () => true,
      (error) => {
        failedToast(error, DOING[command.type] ?? "use the browser", { params: { thread_id: threadId }, retry: () => void run(command) });
        return false;
      },
    );
  return (
    <KeyboardAvoidingView
      behavior="padding"
      keyboardVerticalOffset={Platform.OS === "ios" ? insets.top + 44 : 0}
      style={{ flex: 1, backgroundColor: colors.page }}
    >
      <Stack.Screen options={{ title: "Agent browser" }} />
      {view && open ? (
        <Browser threadId={threadId} view={view} on={focused && live} working={working} run={run} />
      ) : (
        <Empty icon="macwindow" title="No page open" detail="When the agent opens a page in this chat, it shows here." />
      )}
    </KeyboardAvoidingView>
  );
}

function Browser({
  threadId,
  view,
  on,
  working,
  run,
}: {
  threadId: string;
  view: BrowserView;
  on: boolean;
  working: boolean;
  run: (command: BrowserCommand) => Promise<boolean>;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const side = gutter(window.width);
  // The page keeps its own shape, and so does its slot. Page, status and buttons sit together as one group,
  // spare room split around them. A tall page and an open keyboard shrink the slot, never the buttons.
  const pageHeight = (window.width * view.height) / Math.max(1, view.width);
  const shown = view.tabs.length > 0 && !view.problem;
  const driving = view.driver === "user";
  const tab = view.tabs.find((item) => item.id === view.active);
  const web = !!tab && /^https?:/.test(tab.url);
  const menu: MenuItem[] = [
    ...(driving || view.tabs.length > 1
      ? [
          {
            title: "Tabs",
            inline: true,
            children: view.tabs.map((item) => ({
              title: item.title || shortAddress(item.url) || "New tab",
              checked: item.id === view.active,
              disabled: !driving,
              onPress: () => void run({ type: "tab", id: item.id }),
            })),
          },
        ]
      : []),
    ...(driving
      ? [
          {
            title: "Tab actions",
            inline: true,
            children: [
              { title: "New tab", icon: "plus" as const, onPress: () => void run({ type: "new_tab" }) },
              ...(tab ? [{ title: "Close tab", icon: "xmark" as const, onPress: () => void run({ type: "close_tab", id: tab.id }) }] : []),
            ],
          },
        ]
      : []),
    {
      title: "Copy address",
      icon: "doc.on.doc",
      disabled: !web,
      onPress: () => void copyLinkWithToast(tab?.url ?? "", Clipboard.setStringAsync, showToast),
    },
    {
      title: "Open in your browser",
      icon: "arrow.up.right",
      disabled: !web,
      onPress: () =>
        void openAgentBrowserLink(tab?.url ?? "", (url) => Linking.openURL(url), (error, retry) =>
          failedToast(error, "open the link", { retry }),
        ),
    },
    { title: "Close browser and sign out", icon: "xmark.circle", destructive: true, onPress: () => void run({ type: "close" }) },
  ];
  return (
    <>
      <HeaderActions menu={{ label: "Browser actions", items: menu }} />
      <Address url={tab?.url ?? ""} view={view} driving={driving} side={side} run={run} />
      {shown ? <View style={{ flexGrow: 1 }} /> : null}
      {view.tabs.length === 0 ? (
        <NoTab threadId={threadId} on={on} />
      ) : view.problem ? (
        <NoPage threadId={threadId} on={on} problem={view.problem} />
      ) : (
        <View style={{ height: pageHeight, flexShrink: 1, minHeight: 0 }}>
          <AgentBrowserPage threadId={threadId} view={view} on={on} driving={driving && !view.dialog} />
        </View>
      )}
      <View
        style={{
          gap: space.sm,
          paddingHorizontal: side,
          paddingTop: space.md,
          paddingBottom: shown ? space.md : insets.bottom + space.md,
          backgroundColor: colors.surface,
          borderTopWidth: 1,
          borderBottomWidth: shown ? 1 : 0,
          borderTopColor: colors.line,
          borderBottomColor: colors.line,
        }}
      >
        {view.dialog ? (
          <PageDialog key={view.dialog.message} dialog={view.dialog} canAnswer={driving} answer={(accept, text) => void run({ type: "dialog", accept, text })} />
        ) : driving ? (
          <Keys threadId={threadId} typing={view.typing ?? null} />
        ) : null}
        <T variant="footnote" tone="secondary" accessibilityLiveRegion="polite">
          {browserStatusLine(view, working)}
        </T>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          {driving ? (
            <View style={{ flex: 1 }}>
              <Button role="prominent" onPress={() => void run({ type: "release" })}>
                Hand back
              </Button>
            </View>
          ) : (
            <>
              {working && !view.stopped ? (
                <View style={{ flex: 1 }}>
                  <Button label="Stop the agent's use of the browser" onPress={() => void run({ type: "stop" })}>
                    Stop
                  </Button>
                </View>
              ) : null}
              <View style={{ flex: 1 }}>
                <Button role={view.hand_over ? "prominent" : "tinted"} onPress={() => void run({ type: "take" })}>
                  Take control
                </Button>
              </View>
            </>
          )}
        </View>
      </View>
      {/* A tall page or an open keyboard takes the spare room, never the home indicator's. */}
      {shown ? <View style={{ flexGrow: 1, minHeight: insets.bottom }} /> : null}
    </>
  );
}

/** Where the page is. The user can go somewhere else while they have control. */
function Address({ url, view, driving, side, run }: { url: string; view: BrowserView; driving: boolean; side: number; run: (command: BrowserCommand) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  if (!driving)
    return (
      <View style={{ minHeight: 40, justifyContent: "center", paddingHorizontal: side }}>
        <T variant="footnote" tone="secondary" numberOfLines={1}>
          {url.replace(/^https?:\/\//, "") || "New tab"}
        </T>
      </View>
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: side - space.sm, paddingVertical: space.xs }}>
      <IconButton name="chevron.left" label="Back" disabled={!view.can_go_back} onPress={() => void run({ type: "back" })} />
      <IconButton name="arrow.clockwise" label="Reload page" onPress={() => void run({ type: "reload" })} />
      <View style={{ flex: 1 }}>
        <Field
          label="Address"
          hideLabel
          value={draft ?? url}
          onFocus={() => setDraft(url)}
          onBlur={() => setDraft(null)}
          onChangeText={setDraft}
          onSubmitEditing={() => {
            const next = (draft ?? "").trim();
            if (next && next !== url) void run({ type: "go", url: next });
          }}
          selectTextOnFocus
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="go"
          style={{ minHeight: 40, paddingVertical: 8, fontSize: 14 }}
        />
      </View>
    </View>
  );
}

/** Text for the box that has the page's focus, and the keys a phone's keyboard lacks. */
function Keys({ threadId, typing }: { threadId: string; typing: "text" | "secret" | null }) {
  const [text, setText] = useState("");
  const input = useRef<TextInput>(null);
  // A tap into a box on the page brings the keyboard up.
  useEffect(() => {
    if (typing) input.current?.focus();
    else setText("");
  }, [typing]);
  const key = (name: string) => browserHands(threadId).push({ type: "key", key: name });
  const send = () => {
    if (text) browserHands(threadId).push({ type: "text", text });
    else key("Enter");
    setText("");
  };
  return (
    <View style={{ gap: space.xs }}>
      <Field
        ref={input}
        label="Type into the page"
        hideLabel
        placeholder={typing ? "Type into the page" : "Tap a box on the page to type"}
        value={text}
        onChangeText={setText}
        onSubmitEditing={send}
        submitBehavior="submit"
        returnKeyType="send"
        secureTextEntry={typing === "secret"}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        textContentType="none"
        importantForAutofill="no"
        spellCheck={false}
      />
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.xs }}>
        <Button role="plain" size="small" label="Delete the last character" onPress={() => key("Backspace")}>
          Delete
        </Button>
        <Button role="plain" size="small" label="Go to the next field" onPress={() => key("Tab")}>
          Next
        </Button>
        <Button role="plain" size="small" label="Press Enter on the page" onPress={() => key("Enter")}>
          Enter
        </Button>
        <Button role="tinted" size="small" disabled={!text} onPress={send}>
          Type
        </Button>
      </View>
    </View>
  );
}

/** What the page asks. It waits for an answer: the user's while they have control, else the agent's. */
function PageDialog({ dialog, canAnswer, answer }: { dialog: NonNullable<BrowserView["dialog"]>; canAnswer: boolean; answer: (accept: boolean, text?: string) => void }) {
  const { colors } = useTheme();
  const [text, setText] = useState("");
  const prompt = dialog.kind === "prompt";
  return (
    <View style={{ gap: space.sm, padding: space.md, borderRadius: radius.md, backgroundColor: colors.raised }}>
      <T variant="footnote" tone="secondary">
        The page asks
      </T>
      <T>{dialog.message}</T>
      {canAnswer && prompt ? <Field label="Your answer" hideLabel value={text} onChangeText={setText} onSubmitEditing={() => answer(true, text)} autoFocus /> : null}
      {canAnswer ? (
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button role="plain" size="medium" onPress={() => answer(false)}>
            Cancel
          </Button>
          <Button size="medium" onPress={() => answer(true, prompt ? text : undefined)}>
            OK
          </Button>
        </View>
      ) : null}
    </View>
  );
}

/** The user closed the last tab and still has control. */
function NoTab({ threadId, on }: { threadId: string; on: boolean }) {
  useFollowBrowser(threadId, on, 0);
  return (
    <View style={{ flex: 1 }}>
      <Empty icon="macwindow" title="No page open" detail="Enter an address, or hand the browser back." />
    </View>
  );
}

/** Why the tab in front shows nothing, in place of the last picture. */
function NoPage({ threadId, on, problem }: { threadId: string; on: boolean; problem: string }) {
  useFollowBrowser(threadId, on, 0);
  return (
    <View style={{ flex: 1 }}>
      <Empty icon="exclamationmark.triangle" title="This page did not open" detail={problem} />
    </View>
  );
}

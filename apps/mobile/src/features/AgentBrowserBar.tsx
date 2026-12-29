// The bar above the composer while an agent has a page open: what it is doing there, and the way to
// watch it or take over.
import { router } from "expo-router";
import { useEffect } from "react";
import { browserOpen, browserStatusLine } from "../../../../packages/koko-client/src/browserLive";
import { shortAddress, usedBrowser } from "../../../../packages/koko-client/src/browserTools";
import type { Block } from "../../../../packages/koko-client/src/transcript";
import { peekBrowser, useBrowserView, useFollowBrowser } from "../state/agentBrowser";
import type { Thread } from "../state/protocol";
import { useThreadLive } from "../state/runtime";
import { Icon, T, Tap } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";

export function AgentBrowserBar({ thread, blocks }: { thread?: Thread | null; blocks: readonly Block[] }) {
  const { colors } = useTheme();
  const id = thread?.id ?? "";
  const live = useThreadLive(id);
  const view = useBrowserView(id);
  // A call from another machine leaves its steps in the thread it came from.
  const used = !!thread?.inbound || usedBrowser(blocks);
  const working = thread?.status === "running" || thread?.status === "awaiting-approval";
  // A quiet chat may still have a page open: one look tells.
  useEffect(() => {
    if (live && used) peekBrowser(id);
  }, [id, live, used]);
  useFollowBrowser(id, live && used && (working || !!view), 0);
  const tab = view?.tabs.find((item) => item.id === view.active);
  if (!view || !browserOpen(view)) return null;
  const line = working || view.hand_over || view.driver === "user" ? browserStatusLine(view, working) : shortAddress(tab?.url ?? "") || "Browser open";
  // Tapping opens the browser screen. Taking control happens there, once.
  const action = "Open";
  return (
    <Tap
      label={`${action} the agent's browser. ${line}`}
      onPress={() => router.push({ pathname: "/agent-browser", params: { threadId: id } })}
      style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}
    >
      <Icon name="macwindow" color={colors.secondary} size={16} />
      <T variant="footnote" tone={view.hand_over ? "ink" : "secondary"} numberOfLines={2} style={{ flex: 1 }} accessibilityLiveRegion="polite">
        {line}
      </T>
      <T variant="footnote" tone="accent">
        {action}
      </T>
    </Tap>
  );
}

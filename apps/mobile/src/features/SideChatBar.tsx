// The bar above a side chat's composer (#51): back to the main thread,
// switch to another side chat, start another, promote, or close this one.
// It is the only side chat chrome on mobile; the entry itself lives in the
// composer actions and the thread menu.
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import type { Thread } from "../state/protocol";
import { errorText } from "../state/runtime";
import { nextSideChat, sideChatParent, sideChatsOf } from "../state/sideChatModel";
import { useLists } from "../state/useLists";
import { showToast } from "../ui/Toast";
import { Button, T } from "../ui/primitives";
import { space } from "../ui/theme";
import { createSideChat, openThread, promoteSideChat } from "./sideChatActions";
import { archiveThread } from "./threadActions";

export function SideChatBar({ thread }: { thread?: Thread | null }) {
  const lists = useLists(null);
  const [busy, setBusy] = useState<string | null>(null);
  if (!thread) return null;
  const parentId = sideChatParent(thread);
  if (!parentId) return null;
  const parent = lists.threads.find((t) => t.id === parentId) ?? null;
  const siblings = sideChatsOf(lists.threads, parentId);
  const next = nextSideChat(lists.threads, parentId, thread.id);
  const working = thread.status === "running" || thread.status === "awaiting-approval";
  const position = siblings.findIndex((t) => t.id === thread.id);

  async function run(name: string, action: () => Promise<void>, verb: string) {
    if (busy) return;
    setBusy(name);
    try {
      await action();
    } catch (e) {
      showToast(errorText(e, verb));
    } finally {
      setBusy(null);
    }
  }

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 36 }}>
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {siblings.length > 1 && position >= 0
          ? `Side chat ${position + 1} of ${siblings.length}`
          : "Side chat"}
      </T>
      <View style={{ flex: 1 }} />
      <Button
        role="plain"
        size="small"
        icon="arrow.turn.up.left"
        label="Back to the main thread"
        onPress={() => router.dismissTo({ pathname: "/thread/[id]", params: { id: parentId } })}
      >
        Main
      </Button>
      {next && (
        <Button
          role="plain"
          size="small"
          icon="arrow.left.arrow.right"
          label="Switch side chat"
          onPress={() => openThread(next.id)}
        >
          Switch
        </Button>
      )}
      <Button
        role="plain"
        size="small"
        icon="plus"
        label="Start another side chat"
        busy={busy === "new"}
        disabled={!parent || !!busy}
        onPress={() => parent && void run("new", () => createSideChat(parent), "start a side chat")}
      >
        New
      </Button>
      <Button
        role="plain"
        size="small"
        icon="arrow.up.right.square.fill"
        label="Promote to a full thread"
        busy={busy === "promote"}
        disabled={!!busy}
        onPress={() =>
          void run("promote", async () => {
            await promoteSideChat(thread, parent);
            showToast("Promoted to a full thread");
          }, "promote this side chat")
        }
      >
        Promote
      </Button>
      <Button
        role="destructive"
        size="small"
        icon="xmark"
        label="Close this side chat"
        busy={busy === "close"}
        disabled={working || !!busy}
        onPress={() =>
          void run("close", async () => {
            if (await archiveThread(thread.id, thread.updated_at, thread.last_seq))
              router.dismissTo({ pathname: "/thread/[id]", params: { id: parentId } });
          }, "close this side chat")
        }
      >
        Close
      </Button>
    </View>
  );
}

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
import { Button } from "../ui/primitives";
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

  // Text only: the short labels carry the meaning, so an icon beside each
  // word would repeat it and borrow glyphs registered to other actions.
  // No status label: the header already names the side chat and its parent,
  // and five labelled actions do not fit one line on a narrow phone or at
  // large text sizes. The row wraps instead of clipping, so every action
  // stays reachable at 320dp; the position rides on Switch for screen
  // readers.
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: space.xs,
        minHeight: 36,
      }}
    >
      <Button
        role="plain"
        size="small"
        label="Back to the main thread"
        disabled={!!busy}
        onPress={() => router.dismissTo({ pathname: "/thread/[id]", params: { id: parentId } })}
      >
        Main
      </Button>
      {next && (
        <Button
          role="plain"
          size="small"
          label={
            position >= 0
              ? `Switch side chat, ${position + 1} of ${siblings.length}`
              : "Switch side chat"
          }
          disabled={!!busy}
          onPress={() => openThread(next.id, true)}
        >
          Switch
        </Button>
      )}
      {thread.status !== "archived" && (
        <>
          <Button
            role="plain"
            size="small"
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
        </>
      )}
    </View>
  );
}

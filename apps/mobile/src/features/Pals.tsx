// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Koko Pals pieces shared by the list, the chat header and the panel (#248): a Pal's avatar, its one status mark, the
// row menu (pin, hide, duplicate, delete) and the memory receipts under its replies.
import { router } from "expo-router";
import { memo, useState } from "react";
import { Image, View } from "react-native";
import { listedThread, problemFor, refresh } from "../state/runtime";
import { deletePal, duplicatePal, openPal, setPalFlags, usePalAvatarImage, usePalForThread } from "../state/pals";
import { avatarView, readsLabel, type MemoryReceipts, type MemoryRef, type PalMark } from "../state/palsModel";
import type { Pal } from "../state/protocol";
import { Alert } from "../ui/Alert";
import type { MenuItem } from "../ui/menuModel";
import { Icon, T, Tap } from "../ui/primitives";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { haptics } from "../ui/haptics";
import { showToast } from "../ui/Toast";
import { radius, space, useTheme } from "../ui/theme";

/** A Pal's face: its emoji, its uploaded image, or its initial on its colour. */
export function PalAvatar({ pal, size = 36 }: { pal: Pal; size?: number }) {
  const view = avatarView(pal);
  const image = usePalAvatarImage(pal.id, view.kind === "image" ? view.revision : null);
  const box = { width: size, height: size, borderRadius: radius.full, alignItems: "center" as const, justifyContent: "center" as const, overflow: "hidden" as const };
  if (view.kind === "image" && image)
    return <Image accessible={false} source={{ uri: image }} style={{ ...box, backgroundColor: view.background }} />;
  if (view.kind === "emoji")
    return (
      <View accessible={false} style={{ ...box, backgroundColor: view.background }}>
        <T style={{ fontSize: size * 0.56, lineHeight: size * 0.72 }} maxFontSizeMultiplier={1}>
          {view.emoji}
        </T>
      </View>
    );
  return (
    <View accessible={false} style={{ ...box, backgroundColor: view.background }}>
      <T variant="headline" tone="onAccent" style={{ fontSize: size * 0.44, lineHeight: size * 0.56 }} maxFontSizeMultiplier={1}>
        {view.kind === "initial" ? view.letter : ""}
      </T>
    </View>
  );
}

/** A few faces to start from; any emoji can be typed instead. */
export const PAL_EMOJI = ["🙂", "🦊", "🐙", "🌱", "🤖", "📚", "🎧", "🧭"];

export function EmojiChoices({ value, onChange, disabled }: { value: string; onChange: (emoji: string) => void; disabled?: boolean }) {
  const { colors } = useTheme();
  return (
    <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      {PAL_EMOJI.map((emoji) => {
        const selected = value.trim() === emoji;
        return (
          <Tap
            key={emoji}
            label={`Use ${emoji}`}
            selected={selected}
            disabled={disabled}
            feedback="scale"
            onPress={() => {
              haptics.select();
              onChange(emoji);
            }}
            style={{
              width: 44,
              height: 44,
              borderRadius: radius.full,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.surface,
              borderWidth: 2,
              borderColor: selected ? colors.ink : "transparent",
            }}
          >
            <T style={{ fontSize: 22, lineHeight: 28 }} maxFontSizeMultiplier={1}>
              {emoji}
            </T>
          </Tap>
        );
      })}
    </View>
  );
}

/** The one mark a Pal row carries. */
export function PalMarkGlyph({ mark }: { mark: PalMark }) {
  const { colors } = useTheme();
  if (mark === "waiting") return <StatusGlyph phase="waiting" size={16} animated />;
  if (mark === "error") return <StatusGlyph phase="failed" size={16} />;
  if (mark === "unread") return <View accessible={false} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent }} />;
  if (mark === "paused") return <Icon name="pause.circle" size={16} color={colors.muted} />;
  return null;
}

/** Spoken form of a mark, for row labels. */
export function markWords(mark: PalMark): string {
  return mark === "waiting" ? "Waiting for you" : mark === "error" ? "Needs attention" : mark === "unread" ? "New reply" : mark === "paused" ? "Paused" : "";
}

async function act(what: string, work: () => Promise<unknown>) {
  try {
    await work();
  } catch (e) {
    const problem = problemFor(e, what);
    Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
  }
}

/** Open a Pal's one conversation (made the first time) in the ordinary chat screen. */
export async function openPalChat(pal: Pal, replace = false) {
  try {
    const threadId = await openPal(pal.id);
    // A conversation made just now is not in the thread list yet.
    if (!listedThread(threadId)) void refresh().catch(() => {});
    const target = { pathname: "/thread/[id]" as const, params: { id: threadId } };
    if (replace) router.replace(target);
    else router.push(target);
  } catch (e) {
    const problem = problemFor(e, `open ${pal.profile.name}`);
    Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
  }
}

/**
 * Delete asks first and offers to keep the Pal's conversations as ordinary threads. Its profile, personality and
 * memory go either way.
 */
export function confirmDeletePal(pal: Pal, onDeleted?: () => void) {
  const remove = (keepThreads: boolean) =>
    void act("delete the Pal", async () => {
      await deletePal(pal.id, keepThreads);
      showToast(`${pal.profile.name} deleted`);
      onDeleted?.();
    });
  Alert.alert(
    `Delete “${pal.profile.name}”?`,
    "Its profile, personality and memory are removed. This can't be undone. Its chats can stay as ordinary threads.",
    [
      { text: "Cancel", style: "cancel" },
      { text: "Delete, keep chats", onPress: () => remove(true) },
      { text: "Delete with chats", style: "destructive", onPress: () => remove(false) },
    ],
  );
}

/** The long-press menu of a Pal row. */
export function palMenu(pal: Pal): MenuItem[] {
  const name = pal.profile.name;
  const items: MenuItem[] = [
    pal.pinned
      ? { title: "Unpin", icon: "pin.slash", onPress: () => void act("unpin the Pal", () => setPalFlags(pal.id, { pinned: false })) }
      : { title: "Pin", icon: "pin", onPress: () => void act("pin the Pal", () => setPalFlags(pal.id, { pinned: true })) },
    pal.hidden
      ? { title: "Unhide", onPress: () => void act("show the Pal", () => setPalFlags(pal.id, { hidden: false })) }
      : {
          title: "Hide",
          onPress: () =>
            void act("hide the Pal", async () => {
              await setPalFlags(pal.id, { hidden: true });
              showToast(`${name} hidden`, { title: "Undo", onPress: () => void act("show the Pal", () => setPalFlags(pal.id, { hidden: false })) });
            }),
        },
  ];
  if (!pal.built_in)
    items.push({
      title: "Duplicate",
      icon: "doc.on.doc",
      onPress: () =>
        void act("duplicate the Pal", async () => {
          const copy = await duplicatePal(pal.id);
          showToast(`${copy.profile.name} created`);
        }),
    });
  items.push({ title: "Delete", icon: "trash", destructive: true, onPress: () => confirmDeletePal(pal) });
  return items;
}

function openEntry(palId: string | undefined, entry: MemoryRef) {
  router.push({ pathname: "/memory-entry", params: { scope: entry.scope, name: entry.name, ...(palId ? { palId } : {}) } });
}

/** "Remembered: <title>" for each save and a folded "Read N memories" under a Pal's reply; each opens its entry. */
export const MemoryReceiptsRow = memo(function MemoryReceiptsRow({ threadId, receipts }: { threadId: string; receipts: MemoryReceipts }) {
  const { colors } = useTheme();
  const pal = usePalForThread(threadId);
  const [open, setOpen] = useState(false);
  const line = { flexDirection: "row" as const, alignItems: "center" as const, gap: space.xs, minHeight: 32, alignSelf: "flex-start" as const, maxWidth: "90%" as const };
  return (
    <View style={{ paddingTop: space.xs }}>
      {receipts.remembered.map((entry) => (
        <Tap key={`${entry.scope}:${entry.name}`} label={`Remembered: ${entry.title}. Open memory`} feedback="none" onPress={() => openEntry(pal?.id, entry)} style={line}>
          <Icon name="brain" size={13} color={colors.muted} />
          <T variant="footnote" tone="muted" numberOfLines={1} style={{ flexShrink: 1, textDecorationLine: "underline" }}>
            {`Remembered: ${entry.title}`}
          </T>
        </Tap>
      ))}
      {receipts.reads.length > 0 ? (
        <Tap label={readsLabel(receipts.reads.length)} expanded={open} feedback="none" onPress={() => setOpen((value) => !value)} style={line}>
          <Icon name="brain" size={13} color={colors.muted} />
          <T variant="footnote" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            {readsLabel(receipts.reads.length)}
          </T>
          <Icon name={open ? "chevron.down" : "chevron.right"} size={10} color={colors.muted} />
        </Tap>
      ) : null}
      {open
        ? receipts.reads.map((entry) => (
            <Tap
              key={`${entry.scope}:${entry.name}`}
              label={`${entry.title}${entry.scope === "user" ? ", About you" : ""}. Open memory`}
              feedback="none"
              onPress={() => openEntry(pal?.id, entry)}
              style={{ ...line, paddingStart: space.lg }}
            >
              <T variant="footnote" tone="muted" numberOfLines={1} style={{ flexShrink: 1, textDecorationLine: "underline" }}>
                {entry.title}
              </T>
              {entry.scope === "user" ? (
                <T variant="caption" tone="muted">
                  About you
                </T>
              ) : null}
            </Tap>
          ))
        : null}
    </View>
  );
});

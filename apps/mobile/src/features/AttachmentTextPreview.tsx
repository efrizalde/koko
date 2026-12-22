// A text attachment's preview: the file's head as read-only plain text in a
// modal, the image viewer's sibling. The fetch is bounded
// (`fetchAssetTextHead`); a longer file says it shows only the first part.
// Content renders as inert text, never as HTML, whatever the file holds.
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { ToastHost } from "../ui/Toast";
import { DownloadButton } from "./Download";
import { useEffect, useState } from "react";
import { Modal, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  formatBytes,
  textPreviewOf,
  truncatedNote,
  type TextPreview,
} from "../../../../packages/koko-client/src/textPreview";
import {
  fetchAssetTextHead,
  type RequestOwner,
} from "../state/machineRequests";
import { Button, IconButton, T } from "../ui/primitives";
import { space, useTheme, useType } from "../ui/theme";

type Loaded = { preview: TextPreview; shownBytes: number; totalSize: number };

/**
 * The text itself, without a modal or header: the single preview below and
 * the attachment pager each frame it. Only the shown page mounts, so paging
 * fetches each file's head as it arrives, never the whole set up front.
 * `onNote` reports the truncation note for the framing header, or null.
 */
export function AttachmentTextBody({
  assetId,
  owner,
  onNote,
}: {
  assetId: string;
  owner?: RequestOwner;
  onNote?: (note: string | null) => void;
}) {
  const { colors } = useTheme();
  const typography = useType();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setLoaded(null);
    setFailed(false);
    void fetchAssetTextHead(assetId, owner).then((head) => {
      if (!current) return;
      if (!head) {
        setFailed(true);
        return;
      }
      setLoaded({
        preview: textPreviewOf(head.bytes, head.totalSize),
        shownBytes: head.bytes.length,
        totalSize: head.totalSize,
      });
    });
    return () => {
      current = false;
    };
  }, [assetId, owner?.threadId, owner?.machineId, attempt]);
  const preview = loaded?.preview;
  const note =
    preview?.kind === "text" && preview.truncated && loaded
      ? truncatedNote(loaded.shownBytes, loaded.totalSize)
      : null;
  useEffect(() => {
    onNote?.(note);
  }, [note, onNote]);
  if (preview?.kind === "text")
    return (
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: space.lg, paddingBottom: space.lg }}
      >
        <T selectable style={{ ...typography.mono, color: colors.ink }}>
          {preview.text}
        </T>
      </ScrollView>
    );
  return (
    <View style={{ flex: 1, paddingHorizontal: space.lg, gap: space.md, alignItems: "flex-start" }}>
      {failed ? (
        <>
          <T>Couldn't load this preview.</T>
          <Button role="plain" onPress={() => setAttempt((a) => a + 1)}>
            Try again
          </Button>
        </>
      ) : preview?.kind === "binary" ? (
        <T>This file doesn't look like text, so it can't preview.</T>
      ) : (
        <T tone="secondary">Loading preview…</T>
      )}
    </View>
  );
}

export function AttachmentTextPreview({
  assetId,
  name,
  size,
  owner,
  onRemove,
  onClose,
}: {
  assetId: string;
  name: string;
  size: number;
  owner?: RequestOwner;
  /** In the composer: remove the attachment and close. */
  onRemove?: () => void;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [note, setNote] = useState<string | null>(null);
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <GestureHandlerRootView
        accessibilityViewIsModal
        style={{
          flex: 1,
          backgroundColor: colors.background,
          paddingTop: insets.top + space.sm,
          paddingBottom: insets.bottom + space.md,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: space.sm,
            paddingHorizontal: space.lg,
            paddingBottom: space.sm,
          }}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <T variant="headline" numberOfLines={2}>
              {name}
            </T>
            <T variant="footnote" tone="secondary">
              {note ?? formatBytes(size)}
            </T>
          </View>
          <DownloadButton name={name} assetId={assetId} owner={owner} />
          <IconButton name="xmark" label="Close preview" onPress={onClose} />
        </View>
        <AttachmentTextBody assetId={assetId} owner={owner} onNote={setNote} />
        {onRemove && (
          <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
            <Button
              role="destructive"
              onPress={() => {
                onRemove();
                onClose();
              }}
            >
              Remove attachment
            </Button>
          </View>
        )}
        <ToastHost />
      </GestureHandlerRootView>
    </Modal>
  );
}

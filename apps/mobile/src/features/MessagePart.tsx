import { DownloadButton } from "./Download";
import { useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import type { ContentPart } from "../state/protocol";
import { assetSource, assetThumbnailSource, type RequestOwner } from "../state/machineRequests";
import { Icon, T, Tap, styles } from "../ui/primitives";
import { radius } from "../ui/theme";
import { FindText } from "../ui/FindHighlight";
import { AgentResultsList, ThreadMessageCard } from "./OrchestrationParts";
import { SystemRowLine } from "./CoordinatorCards";
import { threadReferenceLabel } from "../../../../packages/koko-client/src/threadReferences";
import { formatDurationMs, isAudioAttachment, isPdfAttachment, isTextAttachment } from "../../../../packages/koko-client/src/mediaTypes";
import { AuthedImage } from "../ui/AuthedImage";
import { AttachmentTextPreview } from "./AttachmentTextPreview";
import { PdfPreviewModal } from "./PdfViewer";

/** `owner` is the thread (or machine) the attachment lives on; without it, the computer the phone is at. */
export function imageSource(part: ContentPart, localUri?: string, owner?: RequestOwner) {
  if (localUri) return { uri: localUri };
  if (part.type === "image")
    return { uri: `data:${part.media_type};base64,${part.data}` };
  // A large image stored outside the event log (#298): fetched from the thread's machine.
  if (part.type === "media" && part.media.mime.startsWith("image/")) return assetSource(part.media.hash, owner);
  if (part.type === "attachment" && part.media_type.startsWith("image/")) {
    const source = assetSource(part.asset_id, owner);
    if (source) return source;
  }
  return undefined;
}

/** The daemon's thumbnail of an attachment image: what a tile loads, and what stands behind the preview while the original loads (#395). */
export function thumbnailSource(part: ContentPart, owner?: RequestOwner) {
  if (part.type === "attachment" && part.media_type.startsWith("image/"))
    return assetThumbnailSource(part.asset_id, owner);
  if (part.type === "media" && part.media.mime.startsWith("image/"))
    return assetThumbnailSource(part.media.hash, owner);
  return undefined;
}

/** A text attachment in a sent message: its name line opens the text preview. */
function TextAttachmentLine({
  part,
  owner,
  onOpenAttachment,
}: {
  part: Extract<ContentPart, { type: "attachment" }>;
  owner?: RequestOwner;
  /** The message pages its attachments together; opening starts at this one. */
  onOpenAttachment?: () => void;
}) {
  const [previewing, setPreviewing] = useState(false);
  return (
    <>
      <Tap
        label={`Preview ${part.name}`}
        onPress={() => (onOpenAttachment ? onOpenAttachment() : setPreviewing(true))}
        style={[styles.line, { paddingHorizontal: 2 }]}
      >
        <Icon name="doc.plaintext" size={15} />
        <T variant="footnote" numberOfLines={1} style={{ flexShrink: 1 }}>
          {part.name}
        </T>
        <Icon name="chevron.right" size={12} />
      </Tap>
      {previewing && (
        <AttachmentTextPreview
          assetId={part.asset_id}
          name={part.name}
          size={part.size}
          owner={owner}
          onClose={() => setPreviewing(false)}
        />
      )}
    </>
  );
}

/** A PDF attachment or media entry: its name line opens the in-app PDF viewer. */
function PdfAttachmentLine({
  assetId,
  name,
  owner,
  onOpenAttachment,
}: {
  assetId: string;
  name: string;
  owner?: RequestOwner;
  onOpenAttachment?: () => void;
}) {
  const [previewing, setPreviewing] = useState(false);
  return (
    <>
      <View style={styles.line}>
        <Tap
          label={`Open ${name}`}
          onPress={() => (onOpenAttachment ? onOpenAttachment() : setPreviewing(true))}
          style={[styles.line, { flex: 1, paddingHorizontal: 2 }]}
        >
          <Icon name="doc" size={15} />
          <T variant="footnote" numberOfLines={1} style={{ flexShrink: 1 }}>
            {name}
          </T>
          <Icon name="chevron.right" size={12} />
        </Tap>
        <DownloadButton name={name} assetId={assetId} owner={owner} />
      </View>
      {previewing && (
        <PdfPreviewModal
          threadId={owner?.threadId}
          assetId={assetId}
          name={name}
          owner={owner}
          onClose={() => setPreviewing(false)}
        />
      )}
    </>
  );
}

export function MessagePart({
  part,
  localUri,
  selectable = true,
  fillImage = false,
  owner,
  onOpenAttachment,
}: {
  part: ContentPart;
  owner?: RequestOwner;
  onOpenAttachment?: () => void;
  localUri?: string;
  selectable?: boolean;
  fillImage?: boolean;
}) {
  const original = imageSource(part, localUri, owner);
  // A tile loads the daemon's thumbnail and falls back to the original when
  // the machine has none to give; a copy already on the phone loads as is.
  const thumb = localUri ? undefined : thumbnailSource(part, owner);
  const source = thumb ?? original;
  if (source)
    return (
      <AuthedImage
        fadeDuration={0}
        source={source}
        fallbackSource={thumb ? original : undefined}
        accessibilityLabel="Attached image"
        style={{
          width: fillImage ? "100%" : 220,
          maxWidth: "100%",
          height: fillImage ? "100%" : 170,
          borderRadius: radius.md,
        }}
        resizeMode="contain"
      />
    );
  if (part.type === "text")
    return (
      <T selectable={selectable}>
        <FindText text={part.text} />
      </T>
    );
  if (part.type === "image") return null;
  if (part.type === "media") {
    const isPdf = isPdfAttachment("", part.media.mime);
    const name = isPdf ? "Document.pdf" : "File";
    if (isPdf)
      return <PdfAttachmentLine assetId={part.media.hash} name={name} owner={owner} onOpenAttachment={onOpenAttachment} />;
    return (
      <View style={styles.line}>
        <T variant="footnote" style={{ flex: 1 }}>{part.media.mime}</T>
        <DownloadButton name={name} assetId={part.media.hash} owner={owner} />
      </View>
    );
  }
  if (part.type === "attachment" && isPdfAttachment(part.name, part.media_type))
    return <PdfAttachmentLine assetId={part.asset_id} name={part.name} owner={owner} onOpenAttachment={onOpenAttachment} />;
  if (part.type === "attachment" && isTextAttachment(part.name, part.media_type))
    return <TextAttachmentLine part={part} owner={owner} onOpenAttachment={onOpenAttachment} />;
  if (part.type === "thread_message") return <ThreadMessageCard part={part} />;
  if (part.type === "agent_results") return <AgentResultsList items={part.items} />;
  if (part.type === "system_row") return <SystemRowLine text={part.text} />;
  if (part.type === "thread_reference")
    return (
      <Tap
        label={`Open referenced conversation, ${threadReferenceLabel(part)}`}
        onPress={() =>
          router.push({
            pathname: "/thread/[id]",
            params: { id: part.thread_id },
          })
        }
        style={[styles.line, { paddingHorizontal: 2 }]}
      >
        <Icon name="text.bubble" size={15} />
        <T variant="footnote" numberOfLines={1} style={{ flexShrink: 1 }}>
          {threadReferenceLabel(part)}
        </T>
        <Icon name="chevron.right" size={12} />
      </Tap>
    );
  if (part.type === "pull_request_reference")
    return (
      <View style={styles.line}>
        <Icon name="arrow.triangle.pull" size={15} />
        <T variant="footnote" numberOfLines={1} style={{ flexShrink: 1 }}>
          {`#${part.number} ${part.title}`}
        </T>
      </View>
    );
  return (
    <View style={styles.line}>
      <Icon
        name={
          part.type === "file_mention"
            ? "doc"
            : part.type === "skill"
              ? "sparkles"
              : part.type === "mention" && part.path.startsWith("koko://project/")
                ? "folder"
                : part.type === "mention" && part.path.startsWith("koko://model/")
                  ? "cpu"
                  : "paperclip"
        }
        size={15}
      />
      <T variant="footnote" style={{ flexShrink: 1 }}>
        {part.type === "attachment"
          ? part.name +
            (isAudioAttachment(part.name, part.media_type) && part.duration_ms != null
              ? ` · ${formatDurationMs(part.duration_ms)}`
              : "")
          : part.type === "skill"
            ? part.name
          : part.type === "file_mention"
            ? part.path
            : part.type === "mention"
              ? (part.display_name ?? part.name)
              : part.name}
      </T>
      {part.type === "attachment" && <DownloadButton name={part.name} assetId={part.asset_id} owner={owner} />}
    </View>
  );
}

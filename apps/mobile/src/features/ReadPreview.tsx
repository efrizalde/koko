// File previews for an expanded Read call: stored media (PDF/documents) and
// binary workspace files reuse the attachment preview modal and the thread
// file screen, both addressed to the thread's own machine through its
// authorized routes. Images are drawn by the work row so they share its tile
// layout and lightbox.
import { DownloadButton } from "./Download";
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { formatBytes } from "../../../../packages/koko-client/src/textPreview";
import { assetSource, machineSource, type RequestSource } from "../state/machineRequests";
import { listedThread, rpc, threadMachine } from "../state/runtime";
import { isRasterImagePath, type ReadFilePreview } from "../state/readPreview";
import { showToast } from "../ui/Toast";
import { Icon, T, Tap, styles } from "../ui/primitives";
import { useTheme } from "../ui/theme";
import { AttachmentTextPreview } from "./AttachmentTextPreview";

/** The tile's bounded image preview on the thread's machine; the original is the fallback in the lightbox. */
export function threadImagePreviewSource(threadId: string, reference: string): RequestSource | undefined {
  return machineSource(`/threads/${encodeURIComponent(threadId)}/image?path=${encodeURIComponent(reference)}&preview=true`, { threadId });
}

/** Open a thread file in the file screen through the thread's machine. */
export async function openThreadFile(threadId: string, path: string, line?: number): Promise<void> {
  try {
    const result = await rpc("threads.files.resolve", { thread_id: threadId, paths: [path] }, threadMachine(threadId));
    const resolved = result.paths[0];
    if (!resolved) {
      showToast("File not found");
      return;
    }
    const projectId = listedThread(threadId)?.project_id;
    router.push({
      pathname: "/file",
      params: { threadId, projectId, path: resolved, scope: "thread", ...(line ? { line: String(line) } : {}) },
    });
  } catch {
    showToast("Could not open file");
  }
}

// The text viewer cannot render PDFs. Offer the native app chooser only on a user tap.
async function openPdf(threadId: string, assetId: string) {
  const source = assetSource(assetId, { threadId });
  if (!source) return showToast("Reconnect to open this PDF");
  try {
    if (!(await Sharing.isAvailableAsync())) return showToast("PDF sharing unavailable");
    const target = new File(Paths.cache, `read-${Date.now()}.pdf`);
    await File.downloadFileAsync(source.uri, target, { headers: source.headers });
    await Sharing.shareAsync(target.uri, { mimeType: "application/pdf", UTI: "com.adobe.pdf", dialogTitle: "Open PDF" });
  } catch {
    showToast("Could not open PDF");
  }
}

function fileDetail(file: ReadFilePreview): string {
  const kind = file.binary
    ? isRasterImagePath(file.name)
      ? "Image file"
      : "Binary file"
    : file.mime === "application/pdf"
      ? "PDF"
      : file.mime
        ? file.mime.split("/").pop() || file.mime
        : "";
  return [kind, file.size != null ? formatBytes(file.size) : ""].filter(Boolean).join(" · ");
}

/** The files a Read call returned: a stored asset opens its bounded preview, a workspace path opens the file screen. */
export function ReadFiles({ files, threadId }: { files: ReadFilePreview[]; threadId: string }) {
  const { colors } = useTheme();
  const [preview, setPreview] = useState<ReadFilePreview | null>(null);
  if (!files.length) return null;
  return (
    <View style={{ gap: 2 }}>
      {files.map((file, index) => {
        const detail = fileDetail(file);
        const open = file.assetId
          ? () => file.mime === "application/pdf" || /\.pdf$/i.test(file.name)
            ? void openPdf(threadId, file.assetId!)
            : setPreview(file)
          : file.path
            ? () => void openThreadFile(threadId, file.path!)
            : undefined;
        const content = (
          <>
            <Icon name="doc" size={15} color={colors.muted} />
            <T variant="footnote" numberOfLines={1} style={{ flexShrink: 1 }}>
              {file.name}
            </T>
            {!!detail && (
              <T variant="footnote" tone="muted" numberOfLines={1}>
                {detail}
              </T>
            )}
            {open && <Icon name="chevron.right" size={12} color={colors.muted} />}
          </>
        );
        return open ? (
          <View key={`${file.assetId ?? file.path ?? file.name}:${index}`} style={styles.line}>
            <Tap label={`Open ${file.name}`} onPress={open} style={[styles.line, { flex: 1, minHeight: 44 }]}>
              {content}
            </Tap>
            {file.assetId ? (
              <DownloadButton name={file.name} assetId={file.assetId} owner={{ threadId }} />
            ) : file.path ? (
              <DownloadButton name={file.name} threadId={threadId} path={file.path} />
            ) : null}
          </View>
        ) : (
          <View key={`${file.name}:${index}`} style={[styles.line, { paddingHorizontal: 2, minHeight: 44 }]}>
            {content}
          </View>
        );
      })}
      {preview?.assetId && (
        <AttachmentTextPreview
          assetId={preview.assetId}
          name={preview.name}
          size={preview.size ?? 0}
          owner={{ threadId }}
          onClose={() => setPreview(null)}
        />
      )}
    </View>
  );
}

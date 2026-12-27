// In-app PDF viewer rendered in `react-native-webview` against the daemon's ticketed virtualized
// PDF.js page (`/pdf/{ticket}/`). Works identically on iOS and Android with zero native rebuilds,
// and loads across paired remote machines via `openMachinePage`.
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useEffect, useRef, useState } from "react";
import { Modal, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { assetSource, machineSource, openMachinePage, type OwnedPage, type RequestOwner } from "../state/machineRequests";
import { errorText, rpc, threadMachine } from "../state/runtime";
import { ToastHost, showToast } from "../ui/Toast";
import { Working } from "../ui/Working";
import { Button, IconButton, T } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";
import { DownloadButton } from "./Download";

/** Export a PDF to the OS share/open sheet on explicit user tap. */
export async function sharePdf({
  threadId,
  path,
  assetId,
  name = "document.pdf",
  owner,
}: {
  threadId?: string;
  path?: string;
  assetId?: string;
  name?: string;
  owner?: RequestOwner;
}) {
  const source = assetId
    ? assetSource(assetId, owner ?? (threadId ? { threadId } : undefined))
    : threadId && path
      ? machineSource(`/threads/${encodeURIComponent(threadId)}/file?path=${encodeURIComponent(path)}`, { threadId })
      : undefined;
  if (!source) {
    showToast("Reconnect to open this PDF");
    return;
  }
  try {
    if (!(await Sharing.isAvailableAsync())) {
      showToast("PDF sharing unavailable");
      return;
    }
    const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_") || "document.pdf";
    const fileName = safe.toLowerCase().endsWith(".pdf") ? safe : `${safe}.pdf`;
    const target = new File(Paths.cache, `pdf-${Date.now()}-${fileName}`);
    await File.downloadFileAsync(source.uri, target, { headers: source.headers });
    await Sharing.shareAsync(target.uri, { mimeType: "application/pdf", UTI: "com.adobe.pdf", dialogTitle: "Open PDF" });
  } catch {
    showToast("Could not open PDF");
  }
}

export function PdfViewerBody({
  threadId,
  path,
  assetId,
  name,
  owner,
}: {
  threadId?: string;
  path?: string;
  assetId?: string;
  name?: string;
  owner?: RequestOwner;
}) {
  const { colors, dark } = useTheme();
  const [url, setUrl] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const webRef = useRef<WebView<unknown>>(null);

  useEffect(() => {
    let alive = true;
    let page: OwnedPage | undefined;
    setUrl(null);
    setLoaded(false);
    setError("");
    if (!threadId || (!path && !assetId)) {
      setError("This PDF cannot be opened right now.");
      return;
    }
    const params = path
      ? { thread_id: threadId, path, open: true }
      : { thread_id: threadId, asset_id: assetId!, open: true };
    const machine = owner?.machineId ?? threadMachine(threadId);
    void rpc("threads.pdfs.get", params, machine)
      .then(async (result) => {
        if (!alive || !result.ticket) return;
        const opened = await openMachinePage(`/pdf/${encodeURIComponent(result.ticket)}/`, owner ?? { threadId });
        if (!alive) {
          opened.close();
          return;
        }
        page = opened;
        setUrl(`${opened.url}#theme=${dark ? "dark" : "light"}`);
      })
      .catch((e) => {
        if (!alive) return;
        setError(
          (e as { code?: number }).code === -32601
            ? "Update Koko on the connected computer to view PDFs in the app."
            : errorText(e, "open this PDF"),
        );
      });
    return () => {
      alive = false;
      page?.close();
    };
  }, [threadId, path, assetId, owner?.threadId, owner?.machineId, attempt]);

  useEffect(() => {
    if (!url || !loaded) return;
    const appearance = dark ? "dark" : "light";
    webRef.current?.injectJavaScript(
      `window.postMessage(${JSON.stringify({ kind: "koko-visual-host", visible: true, theme: { appearance } })}, "*"); true;`,
    );
  }, [dark, url, loaded]);

  if (error) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl, gap: space.md }}>
        <T variant="footnote" tone="secondary" style={{ textAlign: "center" }}>
          {error}
        </T>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button role="tinted" onPress={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
          <Button role="plain" onPress={() => void sharePdf({ threadId, path, assetId, name, owner })}>
            Open in another app
          </Button>
        </View>
      </View>
    );
  }

  if (!url) return <Working label="Opening PDF" />;

  return (
    <WebView
      ref={webRef}
      source={{ uri: url }}
      originWhitelist={["*"]}
      javaScriptEnabled
      domStorageEnabled={false}
      incognito
      allowsLinkPreview={false}
      setSupportMultipleWindows={false}
      nestedScrollEnabled
      onShouldStartLoadWithRequest={(req) => {
        if (!req.url || req.url === "about:blank" || req.url.startsWith("blob:")) return true;
        const normalize = (value: string) => value.split("#")[0]!.replace(/\/+$/, "");
        return normalize(req.url) === normalize(url);
      }}
      onLoadEnd={() => setLoaded(true)}
      onHttpError={(event) => {
        if (event.nativeEvent.statusCode >= 400) setError("Could not load this PDF. Try again.");
      }}
      onError={() => setError("Could not load the PDF viewer. Try again.")}
      style={{ flex: 1, backgroundColor: colors.background }}
    />
  );
}

export function PdfPreviewModal({
  threadId,
  path,
  assetId,
  name,
  owner,
  onRemove,
  onClose,
}: {
  threadId?: string;
  path?: string;
  assetId?: string;
  name: string;
  owner?: RequestOwner;
  /** In the composer: remove the attachment and close. */
  onRemove?: () => void;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal
      visible
      transparent={false}
      animationType="fade"
      onRequestClose={onClose}
      supportedOrientations={["portrait", "landscape-left", "landscape-right", "portrait-upside-down"]}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View
          accessibilityViewIsModal
          style={{
            flex: 1,
            backgroundColor: colors.background,
            paddingTop: insets.top + space.xs,
            paddingBottom: insets.bottom,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              paddingHorizontal: space.sm,
              paddingBottom: space.xs,
              borderBottomWidth: 0.5,
              borderBottomColor: colors.line,
            }}
          >
            <T variant="headline" numberOfLines={1} style={{ flex: 1, paddingLeft: space.xs }}>
              {name}
            </T>
            <IconButton
              name="square.and.arrow.up"
              label={`Open ${name} in another app`}
              onPress={() => void sharePdf({ threadId, path, assetId, name, owner })}
            />
            {assetId ? (
              <DownloadButton name={name} assetId={assetId} owner={owner ?? (threadId ? { threadId } : undefined)} />
            ) : threadId && path ? (
              <DownloadButton name={name} threadId={threadId} path={path} />
            ) : null}
            <IconButton name="xmark" label="Close PDF" onPress={onClose} />
          </View>
          <PdfViewerBody threadId={threadId} path={path} assetId={assetId} name={name} owner={owner} />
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
        </View>
        <ToastHost />
      </GestureHandlerRootView>
    </Modal>
  );
}

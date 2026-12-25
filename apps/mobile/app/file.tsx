// One file: source or rendered Markdown, copy, add to the message, and a quick edit (parity
// P2-9). Saving sends the version the edit started from, so a file that changed on the computer
// is never overwritten silently: the user reloads it or keeps their own text.
import * as Clipboard from "expo-clipboard";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, TextInput, View, useWindowDimensions } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChatFileContext } from "../src/state/chatFileContext";
import type { FilesReadResult } from "../src/state/protocol";
import { errorText, rawErrorMessage, rpc } from "../src/state/runtime";
import { addContext, seedComposerText } from "../src/state/draft";
import { capFileQuoteText, fileQuoteLabel, serializeFileQuote } from "../../../packages/koko-client/src/quoteText";
import { useLists } from "../src/state/useLists";
import { useDownload } from "../src/features/Download";
import { PdfViewerBody, sharePdf } from "../src/features/PdfViewer";
import { isPdfFile } from "../../../packages/koko-client/src/mediaTypes";
import { HeaderActions, type HeaderButton } from "../src/ui/ActionMenu";
import { Alert, confirm } from "../src/ui/Alert";
import { Markdown } from "../src/ui/Markdown";
import { SourceCode } from "../src/ui/SourceCode";
import { Segmented } from "../src/ui/Segmented";
import { showToast } from "../src/ui/Toast";
import { haptics } from "../src/ui/haptics";
import { Button, Empty, ErrorBanner, T } from "../src/ui/primitives";
import { MONO, gutter, inputSelection, space, useTextScale, useTheme, useType } from "../src/ui/theme";
import { Working } from "../src/ui/Working";

/** Largest file the phone reads, and so the largest it can edit whole. */
const MAX_BYTES = 128000;
const CONFLICT = -32004;

export default function FileScreen() {
  const { projectId, threadId, path, scope, line } = useLocalSearchParams<{
    projectId: string;
    threadId?: string;
    path: string;
    scope?: string;
    line?: string;
  }>();
  const { busy: downloading, download } = useDownload();
  const [file, setFile] = useState<FilesReadResult>();
  const [raw, setRaw] = useState(!!line);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const scroll = useRef<ScrollView>(null);
  const { fontScale, width } = useWindowDimensions();
  const typography = useType();
  const { textScale } = useTextScale();
  const insets = useSafeAreaInsets();
  const thread = scope === "thread" && !!threadId;
  const fileContext = useMemo(() => threadId ? { threadId, projectId, basePath: path, scope: scope === "thread" ? "thread" as const : "project" as const } : null, [threadId, projectId, path, scope]);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  // Lines picked for quoting (#411): first tap anchors, second extends, third restarts.
  const [picked, setPicked] = useState<{ start: number; end: number; extending: boolean } | null>(null);
  const [commenting, setCommenting] = useState(false);
  const [note, setNote] = useState("");
  const { colors } = useTheme();
  const name = path.split("/").at(-1) ?? "File";
  const language = path.split(".").at(-1)?.toLowerCase() ?? "";
  const markdown = /^(md|mdx|markdown)$/.test(language);
  const pdf = isPdfFile(path);
  const dirty = editing && !!file && text !== file.content;
  const editable = !pdf && !!file && !file.binary && !file.truncated;
  const read = () =>
    thread
      ? rpc("threads.files.read", { thread_id: threadId!, path, max_bytes: MAX_BYTES })
      : rpc("files.read", { project_id: projectId, path, max_bytes: MAX_BYTES });
  useEffect(() => {
    if (pdf) return;
    let alive = true;
    setError("");
    setFile(undefined);
    void read()
      .then((data) => {
        if (alive) setFile(data);
      })
      .catch((e) => {
        if (alive) setError((e as { code?: number }).code === -32601 ? "Update Koko on the connected computer to open chat file links." : errorText(e, "open this file"));
      });
    return () => {
      alive = false;
    };
  }, [pdf, projectId, threadId, scope, path, retry]);

  async function save(overwrite = false, convertToUtf8 = false) {
    if (!file) return;
    setSaving(true);
    setError("");
    const params = { path, content: text, ...(overwrite ? {} : { expected_version: file.version }), encoding: file.encoding, convert_to_utf8: convertToUtf8 || undefined };
    try {
      const saved = thread
        ? await rpc("threads.files.write", { thread_id: threadId!, ...params })
        : await rpc("files.write", { project_id: projectId, ...params });
      setFile({ ...file, content: text, version: saved.version, size: saved.size, encoding: convertToUtf8 ? undefined : file.encoding });
      setEditing(false);
      haptics.success();
      showToast(`Saved ${name}`);
    } catch (e) {
      const unrepresentable = /cannot be saved in ([^.]+)\./.exec(rawErrorMessage(e));
      if ((e as { code?: number }).code === CONFLICT || /changed on disk/.test(rawErrorMessage(e))) conflict();
      else if (unrepresentable) {
        Alert.alert(`Cannot save in ${unrepresentable[1]}`, "Some characters cannot be saved in this file's encoding. Convert the file to UTF-8, or edit them out and save again.", [
          { text: "Keep editing", style: "cancel" },
          { text: "Convert to UTF-8", onPress: () => void save(false, true) },
        ]);
      } else setError(errorText(e, `save ${name}`));
    } finally {
      setSaving(false);
    }
  }
  function conflict() {
    Alert.alert(`“${name}” changed on your computer`, "Reload it to see the new version and lose your edits, or keep your text and replace the file.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Reload",
        onPress: () =>
          void read().then(
            (data) => {
              setFile(data);
              setText(data.content);
              setEditing(false);
            },
            (e) => setError(errorText(e, "open this file")),
          ),
      },
      { text: "Keep mine", style: "destructive", onPress: () => void save(true) },
    ]);
  }
  function stopEditing() {
    if (!dirty) return setEditing(false);
    confirm({
      title: "Discard your edits?",
      message: `Your changes to ${name} have not been saved.`,
      confirm: "Discard",
      onConfirm: () => setEditing(false),
    });
  }

  function tapLine(line: number) {
    setPicked((current) => {
      if (!current || !current.extending) return { start: line, end: line, extending: true };
      return { start: Math.min(current.start, line), end: Math.max(current.start, line), extending: false };
    });
  }
  function quotePicked(comment: string) {
    if (!file || !picked) return;
    const lines = file.content.split("\n").slice(picked.start - 1, picked.end).join("\n");
    if (!lines.trim()) { showToast("Those lines are blank"); return; }
    const capped = capFileQuoteText(lines, picked.start, picked.end);
    seedComposerText(threadId ?? "new", serializeFileQuote({
      path, startLine: picked.start, endLine: capped.endLine, text: capped.text,
      truncated: capped.truncated, comment,
    }));
    showToast(`Quoted ${fileQuoteLabel({ path, startLine: picked.start, endLine: capped.endLine })}${capped.truncated ? " (truncated)" : ""} in the draft`);
    haptics.success();
    if (threadId) router.dismissTo({ pathname: "/thread/[id]", params: { id: threadId } });
    else router.dismissTo("/new-thread");
  }
  // The same relative path in a worktree can contain different bytes. For
  // project files address the checkout explicitly, through its own thread.
  const lists = useLists(null);
  const projectRoot = lists.projects.find(p => p.id === projectId)?.path;
  const ownerId = thread ? threadId : lists.threads.find(t => t.project_id === projectId && t.id === threadId)?.id
    ?? lists.threads.find(t => t.project_id === projectId && !t.moved)?.id;
  const originalPath = thread ? path : projectRoot && projectRoot.replace(/[\\/]+$/, "") + "/" + path;
  const canSaveText = editable && !file?.encoding;
  const buttons: HeaderButton[] = editing
    ? [
        { title: "Save", prominent: true, disabled: !dirty || saving, onPress: () => void save() },
      ]
    : pdf
      ? [
          ...(ownerId && originalPath
            ? [{
                icon: "square.and.arrow.up" as const,
                label: "Open in another app",
                onPress: () => void sharePdf({ threadId: ownerId, path: originalPath, name }),
              }]
            : []),
          {
            icon: "arrow.down.circle",
            label: downloading ? "Downloading" : "Download",
            disabled: downloading || !(ownerId && originalPath),
            onPress: () => {
              if (ownerId && originalPath) void download({ name, threadId: ownerId, path: originalPath });
            },
          },
        ]
      : [
        {
          icon: "arrow.down.circle",
          label: downloading ? "Downloading" : "Download",
          disabled: downloading || (!(ownerId && originalPath) && !canSaveText),
          onPress: () => {
            if (ownerId && originalPath) void download({ name, threadId: ownerId, path: originalPath });
            else if (file && canSaveText) void download({ name, text: file.content });
          },
        },
        {
          title: "Edit",
          disabled: !editable,
          onPress: () => {
            setText(file!.content);
            setRaw(true);
            setEditing(true);
          },
        },
      ];
  return (
    <ChatFileContext value={fileContext}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: colors.page }}>
        <Stack.Screen
          options={{
            title: name,
            headerBackVisible: !editing,
            gestureEnabled: !dirty,
            headerLeft: editing
              ? () => (
                  <Button role="plain" size="medium" onPress={stopEditing}>
                    Cancel
                  </Button>
                )
              : undefined,
          }}
        />
        <HeaderActions
          buttons={buttons}
          menu={
            editing
              ? undefined
              : {
                  label: "File actions",
                  items: [
                    {
                      title: "Copy contents",
                      icon: "doc.on.doc",
                      disabled: !file || file.binary,
                      onPress: () => {
                        void Clipboard.setStringAsync(file?.content ?? "");
                        showToast("Contents copied");
                      },
                    },
                    {
                      title: "Copy path",
                      icon: "doc.on.doc",
                      onPress: () => {
                        void Clipboard.setStringAsync(path);
                        showToast("Path copied");
                      },
                    },
                  ],
                }
          }
        />
        <View style={{ paddingHorizontal: gutter(width), paddingTop: space.sm, paddingBottom: space.md, gap: space.md }}>
          <T variant="code" tone="muted" numberOfLines={1} ellipsizeMode="middle" selectable>
            {path}{line ? ` · Line ${line}` : ""}{file?.encoding ? ` · ${file.encoding}` : ""}
          </T>
          {markdown && !editing && (
            <Segmented
              compact
              label="Show Markdown as"
              options={[
                { value: "preview", label: "Preview" },
                { value: "raw", label: "Source" },
              ]}
              value={raw ? "raw" : "preview"}
              onChange={(value) => setRaw(value === "raw")}
            />
          )}
          {editing && dirty && (
            <T variant="footnote" tone="secondary">
              Edited · not saved
            </T>
          )}
          <ErrorBanner error={error} onRetry={editing ? undefined : () => setRetry((n) => n + 1)} />
        </View>
        {pdf ? (
          <View style={{ flex: 1 }}>
            <PdfViewerBody threadId={ownerId} path={originalPath} name={name} />
          </View>
        ) : editing ? (
          <TextInput
            value={text}
            onChangeText={setText}
            multiline
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            smartInsertDelete={false}
            textAlignVertical="top"
            accessibilityLabel={`Edit ${name}`}
            {...inputSelection(colors)}
            underlineColorAndroid="transparent"
            style={[
              typography.mono,
              {
                flex: 1,
                color: colors.ink,
                fontFamily: MONO,
                letterSpacing: 0,
                paddingHorizontal: gutter(width),
                paddingBottom: insets.bottom + space.lg,
              },
            ]}
          />
        ) : (
          <>
            <ScrollView
              ref={scroll}
              onContentSizeChange={() => {
                const target = Number(line);
                if (file && raw && Number.isSafeInteger(target) && target > 0) scroll.current?.scrollTo({ y: Math.max(0, (target - 1) * 21 * fontScale * textScale), animated: false });
              }}
              style={{ flex: 1 }}
              contentContainerStyle={{ paddingBottom: space.xl }}
            >
              {!file && !error ? (
                <Working label="Opening file" />
              ) : file?.binary ? (
                <Empty icon="doc" title="Binary file" detail="This file can't be shown as text." />
              ) : file ? (
                markdown && !raw ? (
                  <View style={{ paddingHorizontal: gutter(width) }}>
                    <Markdown text={file.content} />
                  </View>
                ) : (
                  <SourceCode text={file.content} language={language} selected={picked} onLinePress={tapLine} />
                )
              ) : null}
              {file?.truncated && (
                <T variant="footnote" tone="muted" style={{ padding: gutter(width) }}>
                  Showing the first 128 KB. Edit larger files on your computer.
                </T>
              )}
            </ScrollView>
            <View style={{ paddingHorizontal: gutter(width), paddingTop: space.md, paddingBottom: Math.max(insets.bottom, space.lg), gap: space.sm }}>
              {picked && file && !file.binary ? (
                <>
                  <T variant="footnote" tone="secondary" numberOfLines={1} ellipsizeMode="middle">
                    {fileQuoteLabel({ path, startLine: picked.start, endLine: picked.end })}
                    {picked.extending ? " · tap another line to extend" : ""}
                  </T>
                  {commenting && (
                    <TextInput
                      value={note}
                      onChangeText={setNote}
                      autoFocus
                      placeholder="Your comment on these lines…"
                      accessibilityLabel="Comment on these lines"
                      style={{ ...typography.body, color: colors.ink, backgroundColor: colors.card, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10 }}
                    />
                  )}
                  <View style={{ flexDirection: "row", gap: space.sm }}>
                    <View style={{ flex: 1 }}>
                      <Button role="tinted" icon="quote.bubble" onPress={() => quotePicked("")}>
                        Quote
                      </Button>
                    </View>
                    <View style={{ flex: 1 }}>
                      <Button role="tinted" icon="text.bubble" onPress={() => (commenting ? quotePicked(note) : setCommenting(true))}>
                        {commenting ? "Add" : "Comment"}
                      </Button>
                    </View>
                    <Button role="plain" onPress={() => { setPicked(null); setCommenting(false); setNote(""); }}>
                      Clear
                    </Button>
                  </View>
                </>
              ) : (
                <Button
                  role="tinted"
                  icon="paperclip"
                  onPress={() => {
                    addContext(threadId ?? "new", { type: "file_mention", path });
                    if (threadId) router.dismissTo({ pathname: "/thread/[id]", params: { id: threadId } });
                    else router.dismissTo("/new-thread");
                  }}
                >
                  Add to message
                </Button>
              )}
            </View>
          </>
        )}
      </KeyboardAvoidingView>
    </ChatFileContext>
  );
}

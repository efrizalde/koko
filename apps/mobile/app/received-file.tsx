import { router, usePreventRemove } from "expo-router";
import { File } from "expo-file-system";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";
import { formatBytes } from "../../../packages/koko-client/src/textPreview";
import { admitFiles } from "../src/state/attachmentBudgetModel";
import { attachmentQueue, stageAttachment } from "../src/state/attachmentUploads";
import { beginFreeChat } from "../src/state/draft";
import type { RequestOwner } from "../src/state/machineRequests";
import { pickMachine } from "../src/state/machineTarget";
import { providerDisplayName, type Thread } from "../src/state/protocol";
import { clearPendingReceivedFile, usePendingReceivedFile } from "../src/state/receivedFile";
import { receivedFileRefusal, type ReceivedFile } from "../src/state/receivedFileModel";
import { errorText } from "../src/state/runtime";
import { relativeTime } from "../src/state/threadList";
import { useLists } from "../src/state/useLists";
import { Busy } from "../src/ui/Busy";
import { InsetGroup, ListRow, SectionHeader } from "../src/ui/List";
import { Button, Empty, ErrorBanner, Icon } from "../src/ui/primitives";
import { ProviderMark } from "../src/ui/ProviderMark";
import { gutter, space, useTheme } from "../src/ui/theme";

// A file another app handed to Koko (#1675): shown once and attached to
// a new or existing thread on a chosen machine. Leaving without
// attaching cancels and deletes the temporary copy. Attaching stages
// it like a picked file and lands in that composer for review. Nothing
// sends from here.
export default function ReceivedFileScreen() {
  const file = usePendingReceivedFile();
  const lists = useLists(null);
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const scroll = useRef<ScrollView>(null);

  // Header back, swipe back, and Android back all pop this screen
  // without touching the pending file, and the host will not push the
  // same file twice, so leaving has to be the cancel: unmount drops
  // the pending file and its copy. Attaching clears the pending file
  // first, so the cleanup no-ops on that path.
  const pending = useRef(file);
  pending.current = file;
  useEffect(
    () => () => {
      if (pending.current) clearPendingReceivedFile(pending.current, true);
    },
    [],
  );

  // Attaching copies the file; leaving mid-copy could delete the
  // source under it. The rows already disable while busy, the back
  // paths join them until the copy lands or fails.
  const disablePrevention = useRef<() => void>(() => {});
  const disable = usePreventRemove(!!busy, () => {});
  disablePrevention.current = disable;

  // The error banner sits under the file row at the top; a row far
  // down the list would fail off screen without this.
  useEffect(() => {
    if (error) scroll.current?.scrollTo({ y: 0, animated: true });
  }, [error]);

  // iOS names no size or type; the inbox copy itself reports its size.
  const sized = useMemo<ReceivedFile | null>(() => {
    if (!file) return null;
    if (file.size !== undefined) return file;
    try {
      const copy = new File(file.uri);
      return copy.exists ? { ...file, size: copy.size } : file;
    } catch {
      return file;
    }
  }, [file]);
  const refusal = sized ? receivedFileRefusal(sized) : null;

  const sections = useMemo(() => {
    const threads = lists.threads
      .filter((thread) => !thread.subagent && thread.status !== "archived")
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    if (!lists.machines.length)
      return [{ key: "solo", name: "", offline: false, machineId: undefined, threads: threads.slice(0, 20) }];
    return lists.machines.map((machine) => ({
      key: machine.machineId,
      name: machine.name,
      offline: machine.offline,
      machineId: machine.machineId as string | undefined,
      threads: threads
        .filter((thread) => lists.machineOfThread(thread.id)?.machineId === machine.machineId)
        .slice(0, 20),
    }));
  }, [lists]);

  if (!sized) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.page, padding: gutter(width) }}>
        <Empty
          icon="paperclip"
          title="No file waiting"
          detail="Open or share a file to Koko from another app and it lands here."
        />
      </View>
    );
  }

  const cancel = () => {
    clearPendingReceivedFile(file!, true);
    if (router.canGoBack()) router.back();
    else router.replace("/");
  };

  async function attach(target: { key: string; queueKey: string; owner: RequestOwner; go: () => void }) {
    if (busy || refusal) return;
    setBusy(target.key);
    setError("");
    try {
      // The draft's staged uploads count against the same budget a
      // picked file checks, so a full draft refuses here with the budget reason.
      const queued = attachmentQueue(target.queueKey).entries();
      const admission = admitFiles(
        {
          count: queued.length,
          bytes: queued.reduce((sum, entry) => sum + (entry.result?.size ?? entry.meta.size ?? 0), 0),
        },
        [{ name: sized!.name, size: sized!.size }],
      );
      if (admission.refused.length) {
        setError(admission.refused[0]!.reason);
        return;
      }
      await stageAttachment(
        target.queueKey,
        { uri: sized!.uri, name: sized!.name, mimeType: sized!.mimeType, size: sized!.size },
        target.owner,
      );
      // Staged: the queue owns its copy now, the received copy goes.
      disablePrevention.current();
      clearPendingReceivedFile(file!, true);
      target.go();
    } catch (cause) {
      setError(errorText(cause, "attach that file"));
    } finally {
      setBusy("");
    }
  }

  const attachNew = (machineId: string | undefined) => {
    beginFreeChat();
    if (machineId) pickMachine("free", machineId);
    void attach({
      key: `new:${machineId ?? ""}`,
      queueKey: "new",
      owner: machineId ? { machineId } : {},
      go: () => router.replace("/new-thread"),
    });
  };

  const attachThread = (thread: Thread) =>
    void attach({
      key: thread.id,
      queueKey: `thread:${thread.id}`,
      owner: { threadId: thread.id },
      go: () => router.replace({ pathname: "/thread/[id]", params: { id: thread.id } }),
    });

  const detail = sized.size !== undefined ? formatBytes(sized.size) : "";

  return (
    <ScrollView
      ref={scroll}
      style={{ flex: 1, backgroundColor: colors.page }}
      contentContainerStyle={{ padding: gutter(width), paddingBottom: space["2xl"], flexGrow: 1 }}
    >
      <InsetGroup>
        <ListRow
          title={sized.name}
          titleLines={2}
          subtitle={detail || undefined}
          leading={<Icon name="paperclip" size={20} color={colors.secondary} />}
        />
      </InsetGroup>
      <ErrorBanner error={refusal ?? error} />
      {!refusal ? (
        sections.map((section) => (
          // A solo section renders no header, so it carries the group
          // gap itself. An error banner above it already leaves 8
          // below, so the margin tops that up to the same 32.
          <View
            key={section.key}
            style={
              section.name
                ? undefined
                : { marginTop: error ? space.xl : space["2xl"] }
            }
          >
            {section.name ? (
              <SectionHeader
                inset
                title={section.offline ? `${section.name} (away)` : section.name}
              />
            ) : null}
            <InsetGroup>
              <ListRow
                title="New thread"
                leading={<Icon name="square.and.pencil" size={20} color={colors.secondary} />}
                trailing={busy === `new:${section.machineId ?? ""}` ? <Busy /> : undefined}
                label={busy === `new:${section.machineId ?? ""}` ? "New thread, attaching" : undefined}
                disabled={!!busy}
                onPress={() => attachNew(section.machineId)}
              />
              {section.threads.map((thread) => (
                <ListRow
                  key={thread.id}
                  title={thread.title || "Untitled conversation"}
                  subtitle={[lists.projectLabelOf(thread), providerDisplayName(thread.provider.kind)]
                    .filter(Boolean)
                    .join(" · ")}
                  meta={relativeTime(thread.updated_at)}
                  leading={<ProviderMark kind={thread.provider.kind} size={20} />}
                  trailing={busy === thread.id ? <Busy /> : undefined}
                  label={
                    busy === thread.id
                      ? `${thread.title || "Untitled conversation"}, attaching`
                      : undefined
                  }
                  disabled={!!busy}
                  onPress={() => attachThread(thread)}
                />
              ))}
            </InsetGroup>
          </View>
        ))
      ) : null}
      {/* Back is the cancel control. An in-screen Cancel only earns
          its place when this screen is the root and has no back. */}
      {!router.canGoBack() ? (
        <View style={{ paddingTop: space.lg, alignItems: "center" }}>
          <Button role="plain" size="medium" disabled={!!busy} onPress={cancel}>
            Cancel
          </Button>
        </View>
      ) : null}
    </ScrollView>
  );
}

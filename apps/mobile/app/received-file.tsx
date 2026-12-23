import { router } from "expo-router";
import { File } from "expo-file-system";
import { useMemo, useState } from "react";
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
import { InsetGroup, ListRow, SectionHeader } from "../src/ui/List";
import { Button, Empty, ErrorBanner, Icon } from "../src/ui/primitives";
import { ProviderMark } from "../src/ui/ProviderMark";
import { gutter, space, useTheme } from "../src/ui/theme";

// A file another app handed to Koko (#1675): shown once, attached to a
// new or existing thread on a chosen machine, or cancelled with its
// temporary copy. Attaching stages it like a picked file and lands in
// that composer for review. Nothing sends from here.
export default function ReceivedFileScreen() {
  const file = usePendingReceivedFile();
  const lists = useLists(null);
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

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
      // picked file checks, so a full draft refuses here by name.
      const queued = attachmentQueue(target.queueKey).entries();
      const admission = admitFiles(
        {
          count: queued.length,
          bytes: queued.reduce((sum, entry) => sum + (entry.result?.size ?? entry.meta.size ?? 0), 0),
        },
        [{ name: sized!.name, size: sized!.size }],
      );
      if (admission.refused.length) {
        setError(`${sized!.name}: ${admission.refused[0]!.reason}`);
        return;
      }
      await stageAttachment(
        target.queueKey,
        { uri: sized!.uri, name: sized!.name, mimeType: sized!.mimeType, size: sized!.size },
        target.owner,
      );
      // Staged: the queue owns its copy now, the received copy goes.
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

  const detail = [
    sized.mimeType,
    sized.size !== undefined ? formatBytes(sized.size) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.page }}
      contentContainerStyle={{ padding: gutter(width), paddingBottom: space["2xl"], flexGrow: 1 }}
    >
      <InsetGroup>
        <ListRow
          title={sized.name}
          subtitle={detail || undefined}
          leading={<Icon name="paperclip" size={20} color={colors.secondary} />}
        />
      </InsetGroup>
      <ErrorBanner error={refusal ?? error} />
      {!refusal ? (
        sections.map((section) => (
          <View key={section.key}>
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
                  disabled={!!busy}
                  onPress={() => attachThread(thread)}
                />
              ))}
            </InsetGroup>
          </View>
        ))
      ) : null}
      <View style={{ paddingTop: space.lg, alignItems: "center" }}>
        <Button role="plain" size="medium" disabled={!!busy} onPress={cancel}>
          Cancel
        </Button>
      </View>
    </ScrollView>
  );
}

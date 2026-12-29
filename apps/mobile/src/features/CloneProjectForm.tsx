// Clone a repository by its address into a new project on the chosen machine (#461). The daemon picks the
// folder when none is given, clones in the background and adds the project once done; this form starts it and
// follows every listed clone, with Cancel, Try again, Shallow clone and Dismiss.
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { CLONE_COPY, CLONE_POLL_MS, anyCloning, cloneStatusLine, looksLikeRepositoryAddress } from "../../../../packages/koko-client/src/projectClone";
import type { ProjectClone } from "../../../../packages/koko-client/src/types";
import { setDraft } from "../state/draft";
import type { MachineId } from "../state/protocol";
import { errorText, refresh, rpc } from "../state/runtime";
import { CheckRow } from "../ui/CheckRow";
import { InsetGroup, SectionHeader } from "../ui/List";
import { Button, ErrorBanner, Field, Page, T } from "../ui/primitives";
import { space } from "../ui/theme";

export function CloneProjectForm({ header, target, where, initialUrl }: { header: React.ReactNode; target?: MachineId; where: string; initialUrl?: string }) {
  const [url, setUrl] = useState(initialUrl ?? "");
  const [folder, setFolder] = useState("");
  const [shallow, setShallow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [clones, setClones] = useState<ProjectClone[]>([]);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const cloning = anyCloning(clones);

  async function load() {
    try {
      const { clones: next } = await rpc("projects.clone.list", {}, target);
      if (!alive.current) return;
      setClones((before) => {
        if (next.some((c) => c.status === "done" && before.find((b) => b.id === c.id)?.status === "cloning")) void refresh(target);
        return next;
      });
    } catch (e) {
      if (alive.current) setError(errorText(e, "read the clones"));
    }
  }
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!cloning) return;
    const timer = setInterval(() => void load(), CLONE_POLL_MS);
    return () => clearInterval(timer);
  }, [cloning]);

  async function act(run: () => Promise<unknown>, action: string) {
    setError("");
    try {
      await run();
    } catch (e) {
      setError(errorText(e, action));
    }
    await load();
  }
  async function start() {
    if (busy || !looksLikeRepositoryAddress(url)) return;
    setBusy(true);
    await act(async () => {
      await rpc("projects.clone.start", { url: url.trim(), shallow, ...(folder.trim() ? { path: folder.trim() } : {}) }, target);
      setUrl("");
      setFolder("");
    }, "start the clone");
    setBusy(false);
  }
  function open(clone: ProjectClone) {
    if (!clone.project_id) return;
    setDraft({ projectId: clone.project_id, baseBranch: "" });
    router.dismissTo("/new-thread");
  }

  const valid = looksLikeRepositoryAddress(url);
  return (
    <Page>
      {header}
      <View style={{ gap: space.md, marginTop: header ? space.md : 0 }}>
        <Field
          label={CLONE_COPY.address}
          value={url}
          onChangeText={(v) => { setUrl(v); setError(""); }}
          placeholder={CLONE_COPY.addressPlaceholder}
          autoCorrect={false}
          autoCapitalize="none"
          keyboardType="url"
          onSubmitEditing={() => void start()}
        />
        <Field
          label={`${CLONE_COPY.folder} on ${where} (optional)`}
          value={folder}
          onChangeText={(v) => { setFolder(v); setError(""); }}
          placeholder={CLONE_COPY.folderPlaceholder}
          autoCorrect={false}
          autoCapitalize="none"
        />
        <InsetGroup>
          <CheckRow title={CLONE_COPY.shallow} detail={CLONE_COPY.shallowHelp} checked={shallow} onToggle={() => setShallow((v) => !v)} />
        </InsetGroup>
        <ErrorBanner error={error} />
        <Button role="prominent" busy={busy} disabled={!valid} onPress={() => void start()}>
          {CLONE_COPY.start}
        </Button>
      </View>
      {clones.length > 0 && <SectionHeader title="Clones" inset />}
      {clones.map((clone) => (
        <View key={clone.id} accessible accessibilityLabel={`${clone.name}, ${cloneStatusLine(clone)}`} style={{ gap: space.sm, marginBottom: space.md }}>
          <T variant="headline" numberOfLines={1}>{clone.name}</T>
          <T tone="secondary" numberOfLines={1} ellipsizeMode="middle">{clone.path}</T>
          <T tone={clone.status === "failed" ? "negative" : "secondary"}>{cloneStatusLine(clone)}</T>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            {clone.status === "cloning" && (
              <Button size="small" role="plain" onPress={() => void act(() => rpc("projects.clone.cancel", { clone_id: clone.id }, target), "cancel the clone")}>{CLONE_COPY.cancel}</Button>
            )}
            {clone.status === "failed" && (
              <Button size="small" onPress={() => void act(() => rpc("projects.clone.retry", { clone_id: clone.id, shallow: clone.shallow }, target), "try the clone again")}>{CLONE_COPY.retry}</Button>
            )}
            {clone.status === "failed" && !clone.shallow && (
              <Button size="small" role="plain" onPress={() => void act(() => rpc("projects.clone.retry", { clone_id: clone.id, shallow: true }, target), "try the clone again")}>{CLONE_COPY.retryShallow}</Button>
            )}
            {clone.status === "done" && (
              <Button size="small" onPress={() => open(clone)}>New chat</Button>
            )}
            {clone.status !== "cloning" && (
              <Button size="small" role="plain" onPress={() => void act(() => rpc("projects.clone.dismiss", { clone_id: clone.id }, target), "dismiss the clone")}>{CLONE_COPY.dismiss}</Button>
            )}
          </View>
        </View>
      ))}
    </Page>
  );
}

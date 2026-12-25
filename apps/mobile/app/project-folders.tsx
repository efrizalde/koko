import { Stack, router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { RpcCallError } from "../../../packages/koko-client/src/client";
import {
  ACCESS_HINT,
  PLAIN_FOLDER_NOTE,
  accessLabel,
  addCandidates,
  addExistingProjects,
  aliasProblem,
  applyParams,
  draftChanged,
  draftFromProject,
  draftPaths,
  existingProjectChoices,
  moveRoot,
  relocateRoot,
  removeRoot,
  saveBlocker,
  setRootAccess,
  setRootAlias,
  supportsLocateMain,
  supportsProjectRootsExistingProject,
  supportsProjectRootsLocate,
  withIssues,
  type RootsDraft,
} from "../../../packages/koko-client/src/projectRoots";
import { PROJECT_ROOTS_MAX, codes, type ProjectsBrowseResult, type RootIssue } from "../../../packages/koko-client/src/types";
import { homeOf, shortPath } from "../src/state/projectList";
import { currentClient, errorText, machineHub, refresh, rpc } from "../src/state/runtime";
import { useLists } from "../src/state/useLists";
import { Alert } from "../src/ui/Alert";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../src/ui/List";
import type { MenuItem } from "../src/ui/menuModel";
import { Button, Empty, ErrorBanner, Page, T } from "../src/ui/primitives";
import { space } from "../src/ui/theme";

// A project's additional folders on the phone (#997): the same one-batch draft as the desktop's Folders dialog
// (`projectRoots.ts`). Folders are picked from the host's own folder browser, or an existing project on the same
// computer joins by its main folder alone. Both are previewed by the daemon, reviewed
// (name, access, order, removal) and saved once with the revision the draft started from. Back discards the draft.
export default function ProjectFolders() {
  const { projectId } = useLocalSearchParams<{ projectId: string }>();
  const lists = useLists(null);
  const project = lists.projects.find((p) => p.id === projectId);
  if (!project)
    return (
      <Page>
        <Stack.Screen options={{ title: "Folders" }} />
        <T tone="secondary">This project is no longer on your computer.</T>
      </Page>
    );
  return <FoldersEditor key={project.id} project={project} projects={lists.projects} />;
}

/** The host's case rule for comparing paths: Windows and macOS fold case. */
const foldCaseOf = (path: string) => /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/Users/");

function FoldersEditor({ project, projects }: { project: NonNullable<ReturnType<typeof useLists>["projects"][number]>; projects: ReturnType<typeof useLists>["projects"] }) {
  const target = machineHub().routeFor({ project_id: project.id });
  const hostId = target ?? "here";
  const home = homeOf(currentClient()?.info?.data_dir);
  const foldCase = foldCaseOf(project.path);
  const [draft, setDraft] = useState<RootsDraft>(() => draftFromProject(project, hostId));
  const [busy, setBusy] = useState<"adding" | "saving" | null>(null);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [browse, setBrowse] = useState<ProjectsBrowseResult | null>(null);
  const [locateKey, setLocateKey] = useState<string | null>(null);
  const [pickingProject, setPickingProject] = useState(false);
  const canLocate = supportsProjectRootsLocate(currentClient()?.info?.features);
  const canLocateMain = supportsLocateMain(currentClient()?.info?.features);
  const [mainMissing, setMainMissing] = useState(false);
  const canAddProject = supportsProjectRootsExistingProject(currentClient()?.info?.features);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  // Ask the daemon whether the main folder is still there; only it can see the host's disk.
  useEffect(() => {
    let live = true;
    rpc("projects.roots.preview", { project_id: project.id, paths: [], draft: draftPaths(draft) }, target).then(
      (result) => { if (live) setMainMissing(!!result.main_missing); },
      () => {},
    );
    return () => { live = false; };
    // Once, when the screen opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = async (path?: string) => {
    const ticket = ++generation.current;
    setError("");
    try {
      const result = await rpc("projects.browse", path ? { path } : {}, target);
      if (ticket === generation.current) setBrowse(result);
    } catch (e) {
      if (ticket === generation.current) setError(errorText(e, "open that folder"));
    }
  };

  const add = async (path: string) => {
    const ticket = ++generation.current;
    if (locateKey === "main") {
      setBusy("adding");
      setError("");
      try {
        await rpc("projects.locate_main", { project_id: project.id, path, draft: draftPaths(draft) }, target);
        if (ticket !== generation.current) return;
        setMainMissing(false);
        setLocateKey(null);
        setBrowse(null);
        void refresh();
      } catch (e) {
        if (ticket === generation.current) setError(errorText(e, "locate the main folder"));
      } finally {
        if (ticket === generation.current) setBusy(null);
      }
      return;
    }
    setBusy("adding");
    setError("");
    try {
      const others = locateKey ? draft.rows.filter((row) => row.key !== locateKey && !row.problem).map((row) => row.path) : draftPaths(draft);
      const result = await rpc("projects.roots.preview", { project_id: project.id, paths: [path], draft: others });
      if (ticket !== generation.current) return;
      if (locateKey && result.candidates[0]) setDraft((current) => relocateRoot(current, locateKey, result.candidates[0]));
      else setDraft((current) => addCandidates(current, { hostId, projectId: project.id }, result.candidates, foldCase));
      setLocateKey(null);
      setBrowse(null);
    } catch (e) {
      if (ticket === generation.current) setError(errorText(e, "check that folder"));
    } finally {
      if (ticket === generation.current) setBusy(null);
    }
  };

  const addProject = async (choice: (typeof projects)[number]) => {
    const ticket = ++generation.current;
    setBusy("adding");
    setError("");
    try {
      const result = await rpc("projects.roots.preview", { project_id: project.id, paths: [choice.path], draft: draftPaths(draft) }, target);
      if (ticket !== generation.current) return;
      const candidate = result.candidates[0];
      if (candidate) setDraft((current) => addExistingProjects(current, { hostId, projectId: project.id }, [{ project: choice, candidate }], foldCase));
      setPickingProject(false);
    } catch (e) {
      if (ticket === generation.current) setError(errorText(e, "check that project"));
    } finally {
      if (ticket === generation.current) setBusy(null);
    }
  };

  const save = async () => {
    if (busy || saveBlocker(draft) || !draftChanged(draft)) return;
    const ticket = ++generation.current;
    setBusy("saving");
    setError("");
    setStale(false);
    try {
      await rpc("projects.roots.apply", applyParams(draft));
      if (ticket !== generation.current) return;
      void refresh();
      router.back();
    } catch (e) {
      if (ticket !== generation.current) return;
      if (e instanceof RpcCallError && e.code === codes.CONFLICT) setStale(true);
      else {
        const issues = e instanceof RpcCallError ? ((e.data as { problems?: RootIssue[] } | null)?.problems ?? null) : null;
        if (issues?.length) setDraft((current) => withIssues(current, issues));
        setError(errorText(e, "save the folders"));
      }
    } finally {
      if (ticket === generation.current) setBusy(null);
    }
  };

  // Rename edits the draft only, like access and order. A name another folder already uses stays
  // on the row with its problem note and blocks Save, so the clash is visible before anything saves.
  const rename = (row: (typeof draft.rows)[number]) =>
    Alert.prompt(
      `Rename “${row.alias}”`,
      "This name is only in this project. The folder on disk keeps its name.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Rename",
          onPress: (value?: string) => {
            const alias = value?.trim();
            if (!alias || alias === row.alias) return;
            setDraft((d) => setRootAlias(d, row.key, alias));
          },
        },
      ],
      "plain-text",
      row.alias,
    );

  const blocker = saveBlocker(draft);
  const full = draft.rows.length >= PROJECT_ROOTS_MAX;
  const sameMachine = projects.filter((choice) => machineHub().routeFor({ project_id: choice.id }) === target);
  const choices = existingProjectChoices(sameMachine, project, draft, foldCase);

  return (
    <Page grouped>
      <Stack.Screen options={{ title: "Folders" }} />
      {stale ? (
        <ErrorBanner
          error="The project’s folders changed on another device. Reload them, then make your changes again."
          onRetry={() => {
            setDraft(draftFromProject(project, hostId));
            setStale(false);
          }}
        />
      ) : null}
      <ErrorBanner error={error || undefined} />

      <SectionHeader title="Main folder" inset first />
      <InsetGroup>
        <ListRow
          title={project.name}
          subtitle={mainMissing ? `${shortPath(project.path, home)} · Not found on disk.` : shortPath(project.path, home)}
          subtitleLines={mainMissing ? 2 : 1}
          leading={mainMissing ? "exclamationmark.triangle" : "folder"}
          meta="Read & write"
          menu={mainMissing && canLocateMain ? [{ title: "Locate folder…", onPress: () => { setLocateKey("main"); void open(); } } as MenuItem] : undefined}
          menuTitle={project.name}
        />
      </InsetGroup>
      <SectionFooter inset>{"Every chat works here. It is the project’s identity and can’t be removed here."}</SectionFooter>

      <SectionHeader title="Additional folders" inset count={draft.rows.length} />
      <InsetGroup>
        {draft.rows.length ? (
          draft.rows.map((row, index) => {
            const alias = aliasProblem(draft, row.key);
            const note = row.problem?.message ?? alias ?? (row.missing ? "Not found on disk." : row.isGit ? null : PLAIN_FOLDER_NOTE);
            const menu: MenuItem[] = [
              { title: "Rename…", icon: "pencil.line", onPress: () => rename(row) },
              { title: accessLabel("read_write"), subtitle: ACCESS_HINT.read_write, checked: row.access === "read_write", onPress: () => setDraft((d) => setRootAccess(d, row.key, "read_write")) },
              { title: accessLabel("read_only"), subtitle: ACCESS_HINT.read_only, checked: row.access === "read_only", onPress: () => setDraft((d) => setRootAccess(d, row.key, "read_only")) },
              ...(row.missing && canLocate
                ? [{ title: "Locate folder…", onPress: () => { setLocateKey(row.key); void open(mainMissing ? undefined : project.path); } } as MenuItem]
                : []),
              { title: "Move up", icon: "arrow.up.circle.fill", disabled: index === 0, onPress: () => setDraft((d) => moveRoot(d, row.key, -1)), inline: true },
              { title: "Move down", icon: "arrow.down.circle.fill", disabled: index === draft.rows.length - 1, onPress: () => setDraft((d) => moveRoot(d, row.key, 1)) },
              { title: "Remove from project", icon: "minus.circle", destructive: true, onPress: () => setDraft((d) => removeRoot(d, row.key)), inline: true },
            ];
            return (
              <ListRow
                key={row.key}
                title={row.alias}
                subtitle={[shortPath(row.path, home), row.branch, note].filter(Boolean).join(" · ")}
                subtitleLines={2}
                leading={row.isGit ? "arrow.triangle.branch" : "folder"}
                meta={accessLabel(row.access)}
                destructive={!!row.problem}
                menu={menu}
                menuTitle={row.alias}
              />
            );
          })
        ) : (
          <Empty variant="inline" title="No additional folders." detail="Add repositories or reference folders from anywhere on this computer." />
        )}
      </InsetGroup>
      <SectionFooter inset>
        {"Folders stay where they are; nothing is moved or copied. A chat keeps the folders it starts with."}
      </SectionFooter>

      {pickingProject ? (
        <>
          <SectionHeader title="Add a project" inset />
          <InsetGroup>
            {choices.length ? (
              choices.map((choice) => (
                <ListRow
                  key={choice.id}
                  title={choice.name}
                  subtitle={shortPath(choice.path, home)}
                  subtitleLines={1}
                  leading={choice.is_git ? "arrow.triangle.branch" : "folder"}
                  disabled={busy !== null || full}
                  onPress={() => void addProject(choice)}
                />
              ))
            ) : (
              <Empty variant="inline" title="No other projects can be added." detail="Projects already in this one are not listed." />
            )}
          </InsetGroup>
          <SectionFooter inset>{"Only the project's main folder joins. Its other folders and chats stay its own."}</SectionFooter>
        </>
      ) : null}

      {browse ? (
        <>
          <SectionHeader title={locateKey ? `Locate ${locateKey === "main" ? project.name : draft.rows.find((row) => row.key === locateKey)?.alias ?? "folder"} in ${shortPath(browse.path, home)}` : `Choose a folder in ${shortPath(browse.path, home)}`} inset />
          <InsetGroup>
            <ListRow title={locateKey ? "Use this folder" : "Add this folder"} leading="folder.badge.plus" disabled={busy !== null || (!locateKey && full)} onPress={() => void add(browse.path)} />
            {browse.parent ? <ListRow title="Parent folder" leading="arrow.uturn.up" onPress={() => void open(browse.parent!)} /> : null}
            {browse.directories.map((d) => (
              <ListRow key={d.path} title={d.name} leading="folder" chevron onPress={() => void open(d.path)} />
            ))}
            {!browse.directories.length ? <Empty variant="inline" title="No subfolders here." /> : null}
          </InsetGroup>
          {browse.has_more ? <SectionFooter inset>{"Some folders aren’t listed. Open a folder to see inside it."}</SectionFooter> : null}
        </>
      ) : null}

      <View style={{ gap: space.md, marginTop: space.lg }}>
        {!browse && !pickingProject ? (
          <>
            <Button role="tinted" icon="folder.badge.plus" disabled={busy !== null || full} onPress={() => void open(project.path)}>
              {full ? `${PROJECT_ROOTS_MAX} folders is the most a project can have` : "Add folder…"}
            </Button>
            {canAddProject ? (
              <Button role="plain" disabled={busy !== null || full} onPress={() => setPickingProject(true)}>
                Add a project…
              </Button>
            ) : null}
          </>
        ) : pickingProject ? (
          <Button role="plain" onPress={() => setPickingProject(false)}>
            Done choosing
          </Button>
        ) : (
          <Button role="plain" onPress={() => { setLocateKey(null); setBrowse(null); }}>
            Done browsing
          </Button>
        )}
        <Button busy={busy === "saving"} disabled={!draftChanged(draft) || !!blocker || busy !== null} onPress={() => void save()}>
          Save
        </Button>
        {blocker && draftChanged(draft) ? <T tone="secondary">{blocker}</T> : null}
      </View>
    </Page>
  );
}

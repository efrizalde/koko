import { agentCommandSkills, nativeCommandSpecs } from "../../../../packages/koko-client/src/nativeCommands";
import { providerDisplayName } from "../../../../packages/koko-client/src/types";
import { matchSearchText, prepareSearchQuery, prepareSearchText } from "../../../../packages/koko-client/src/searchText";
// The composer's completion panel. `/` lists actions, commands and skills; `$` skills;
// `@` the draft's own attachments first (`@image1`, #244), then threads, notes, tasks,
// files and plugins, with a filter at the top and typed
// prefixes (`@note:login`, `@task:ADE-12`, `@thread:`) as on the desktop (parity P2-6).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import { threadAgeLabel, threadAgentLabel, threadReferencePart } from "../../../../packages/koko-client/src/threadReferences";
import { modelMentionPart, noteMentionPart, palMentionPart, projectMentionPart, taskMentionPart } from "../../../../packages/koko-client/src/userInput";
import { rankMentionPals } from "../../../../packages/koko-client/src/pals";
import { pullReferencePart } from "../../../../packages/koko-client/src/composerTokens";
import { pullPickerLabels, pullPickerRow } from "../../../../packages/koko-client/src/pullRequests";
import { attachmentMentionRows, type AttachmentMention } from "../state/attachmentMentions";
import { parseMentionQuery } from "../state/composerDraftModel";
import { getRecentMentionPalIds, usePals } from "../state/pals";
import { PalAvatar } from "./Pals";
import { isFreeChatProject, type PullRequest } from "../../../../packages/koko-client/src/types";
import { isChildThread } from "../../../../packages/koko-client/src/subagents";
import { uniqueSkills } from "../../../../packages/koko-client/src/skillSources";
import {
  capabilityPart,
  commandText,
  rankSkillMatches,
  type ComposerTrigger,
} from "../state/capabilities";
import type {
  ContentPart,
  ProviderCommand,
  ProviderKind,
  SkillInfo,
} from "../state/protocol";
import { errorText, rpc, useApp } from "../state/runtime";
import { useNotes } from "../state/notes";
import { useTasks } from "../state/tasks";
import { InsetGroup, ListRow } from "../ui/List";
import { Segmented } from "../ui/Segmented";
import { EdgeFadeScroll } from "../ui/EdgeFadeScroll";
import type { IconName } from "../ui/icons";
import { IconButton, T } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { useLists } from "../state/useLists";

type MentionFilter = "all" | "pal" | "thread" | "note" | "task" | "file" | "project" | "model";
/** Under All, a few of each kind; a filter shows its kind's full list. */
const PER_KIND = 3;
const LIMIT = 20;

type Row = {
  id: string;
  kind: "action" | "command" | "skill" | "plugin" | "pal" | "thread" | "note" | "task" | "file" | "project" | "model" | "pull" | "attachment";
  title: string;
  detail: string;
  part?: ContentPart;
  action?: string;
  /** A draft attachment's label (`image1`): picking it inserts `@image1`, nothing is added. */
  attachmentLabel?: string;
  icon?: IconName;
  leading?: ReactNode;
};
const ICONS: Record<Row["kind"], IconName> = {
  action: "command",
  command: "command",
  skill: "sparkles",
  plugin: "puzzlepiece.extension",
  pal: "person.crop.circle",
  thread: "text.bubble",
  note: "square.and.pencil",
  task: "checklist",
  file: "doc.plaintext",
  project: "folder",
  model: "cpu",
  pull: "arrow.triangle.pull",
  attachment: "paperclip",
};

export function ComposerSuggestions({
  trigger,
  projectId,
  provider,
  instance,
  threadId,
  commands,
  actions,
  attachments,
  palMentionsSupported = false,
  onAction,
  onPick,
  onPickAttachment,
  onDismiss,
  onCatalog,
  onEmptySpace,
}: {
  trigger: ComposerTrigger;
  projectId: string;
  provider: ProviderKind;
  instance?: string;
  /** The thread being written in: it never suggests itself. */
  threadId?: string;
  commands: ProviderCommand[];
  actions: { name: string; description: string }[];
  /** The draft's own attachments, listed first under `@` by their stable labels (#244). */
  attachments: AttachmentMention[];
  /** Whether Pals can be tagged in this thread. */
  palMentionsSupported?: boolean;
  onAction: (name: string) => void;
  onPick: (part: ContentPart) => void;
  onPickAttachment: (label: string) => void;
  onDismiss: () => void;
  onCatalog: (skills: SkillInfo[]) => void;
  onEmptySpace?: () => void;
}) {
  const { colors } = useTheme();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  // Project references resolve on the thread's machine, so offer its copies.
  const threadMachine = threadId ? lists.ownerOf(threadId)?.machineId : undefined;
  const projectLists = useLists(threadMachine ?? null);
  const notes = useNotes();
  const tasks = useTasks();
  const pals = usePals();
  const [filter, setFilter] = useState<MentionFilter>("all");
  const activeFilter: MentionFilter = filter === "pal" && !palMentionsSupported ? "all" : filter;
  const [skillsLoading, setSkillsLoading] = useState(true);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [pulls, setPulls] = useState<PullRequest[]>([]);
  const [pullsError, setPullsError] = useState<unknown>(null);
  const [pullsLoading, setPullsLoading] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const mention = trigger.marker === "@";
  const hash = trigger.marker === "#";
  const pullLabels = pullPickerLabels(hash ? projectLists.projects.find(project => project.id === projectId) : undefined);
  const pullNoun = pullLabels.title.toLowerCase();
  const parsed = mention ? parseMentionQuery(trigger.query, palMentionsSupported) : { kind: null, term: trigger.query };
  const kind = parsed.kind ?? (activeFilter === "all" ? null : activeFilter);
  const wantsCatalog = !hash && (!mention || kind === null || kind === "plugin");
  useEffect(() => {
    let alive = true;
    setSkills([]);
    setSkillsLoading(true);
    if (!projectId || !wantsCatalog) {
      setSkillsLoading(false);
      return;
    }
    void rpc("skills.list", { project_id: projectId, provider, instance, skills_only: !mention })
      .then((r) => {
        if (alive) {
          const catalog = uniqueSkills(r.skills);
          setSkills(catalog.filter((s) => s.enabled));
          onCatalog(catalog);
          setSkillsLoading(false);
        }
      })
      .catch((e) => {
        if (alive) {
          setError(errorText(e, "find commands"));
          setSkillsLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [projectId, provider, instance, onCatalog, wantsCatalog, mention]);
  const wantsFiles = mention && (kind === null || kind === "file");
  useEffect(() => {
    let alive = true;
    setFiles([]);
    setError("");
    if (!wantsFiles || !projectId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = setTimeout(() => {
      void rpc("files.search", {
        project_id: projectId,
        query: parsed.term,
        limit: 30,
      })
        .then((r) => {
          if (alive) setFiles(r.files);
        })
        .catch((e) => {
          if (alive) setError(errorText(e, "find files"));
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, parsed.term ? 60 : 0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [projectId, wantsFiles, parsed.term]);
  useEffect(() => {
    if (!hash) return;
    let alive = true;
    setPullsLoading(true);
    setPulls([]);
    setPullsError(null);
    if (!projectId) {
      setPullsLoading(false);
      return;
    }
    void rpc("github.pr.list", { project_id: projectId, state: "all", limit: 30 })
      .then((r) => {
        if (alive) setPulls(r.pull_requests);
      })
      .catch((e) => {
        if (alive) setPullsError(e);
      })
      .finally(() => {
        if (alive) setPullsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [hash, projectId]);
  const preparedTerm = prepareSearchQuery(parsed.term);
  const matches = (s: string) => !preparedTerm.folded || matchSearchText(prepareSearchText(s), preparedTerm) !== null;
  const rows = useMemo(() => {
    const take = (list: Row[], k: Row["kind"]) =>
      list.slice(0, kind === null && mention ? PER_KIND : kind === k || !mention ? LIMIT : 0);
    if (hash) {
      const query = trigger.query.trim().toLowerCase();
      const digits = /^\d+$/.test(query);
      const branch = app.threads.find((t) => t.id === threadId)?.worktree?.branch;
      const scored: { pr: PullRequest; score: number }[] = [];
      for (const pr of pulls) {
        let score: number | null;
        if (!query) score = 0;
        else if (digits) score = String(pr.number) === query ? 0 : String(pr.number).startsWith(query) ? 1 : null;
        else score = matches(`${pr.title} ${pr.author} #${pr.number}`) ? 0 : null;
        if (score === null) continue;
        if (pr.state !== "OPEN") score += 4;
        scored.push({ pr, score });
      }
      return scored
        .sort((a, b) => Number(b.pr.head === branch) - Number(a.pr.head === branch) || a.score - b.score || b.pr.updated_at.localeCompare(a.pr.updated_at))
        .slice(0, LIMIT)
        .map(({ pr }): Row => {
          const { title, number } = pullPickerRow(pr);
          return {
            id: `pull:${pr.number}:${pr.url}`,
            kind: "pull",
            title,
            detail: `${number}${pr.author ? ` · ${pr.author}` : ""}${pr.head === branch ? " · Linked" : pr.is_draft ? " · Draft" : ""}`,
            part: pullReferencePart(pr, projectId),
          };
        });
    }
    if (!mention)
      return [
        ...(trigger.marker === "/"
          ? actions
              .filter((a) => matches(a.name + " " + a.description))
              .map((a): Row => ({ id: `action:${a.name}`, kind: "action", title: `/${a.name}`, detail: a.description, action: a.name }))
          : []),
        ...(trigger.marker === "/"
          ? nativeCommandSpecs(commands, provider)
              .filter((c) => matches(c.name + " " + c.description))
              .map((c): Row => ({
                id: `command:${c.name}`,
                kind: "command",
                title: c.label,
                detail: `${providerDisplayName(provider)} · ${c.description}`,
                part: { type: "text", text: commandText(c.invocation) },
              }))
          : []),
        // An ACP agent's own `$` commands are skills of its own. Skill
        // names match by abbreviation, ranked as on the desktop; action
        // and command rows above keep their plain matching.
        ...rankSkillMatches(
          [...agentCommandSkills(commands, provider), ...skills].filter((s) => s.scope !== "plugin"),
          trigger.query,
        ).map((s): Row => ({ id: s.path, kind: "skill", title: s.display_name || s.name, detail: s.description || "Skill", part: capabilityPart(s) })),
      ];
    const palRows: Row[] =
      palMentionsSupported && (kind === null || kind === "pal")
        ? rankMentionPals(pals.pals, parsed.term, getRecentMentionPalIds(), kind === "pal" ? LIMIT : PER_KIND).map(
            (pal): Row => ({
              id: `pal:${pal.id}`,
              kind: "pal",
              title: pal.profile.name,
              detail: pal.profile.description.split("\n").find((line) => line.trim())?.trim() || "Pal",
              part: palMentionPart({ id: pal.id, name: pal.profile.name }),
              leading: <PalAvatar pal={pal} size={24} />,
            }),
          )
        : [];
    const threads: Row[] = app.threads
      .filter((t) => t.id !== threadId && t.status !== "archived" && !isChildThread(t) && matches(t.title))
      .map((t) => ({
        id: `thread:${t.id}`,
        kind: "thread",
        title: t.title || "Untitled thread",
        detail: `${threadAgentLabel(t)} · ${threadAgeLabel(t.updated_at)}`,
        part: threadReferencePart(t),
      }));
    const noteRows: Row[] = notes.notes
      .filter((n) => !n.deleted_at && (matches(n.title) || matches(n.preview)))
      .sort((a, b) => Number(b.project_id === projectId) - Number(a.project_id === projectId))
      .map((n) => ({
        id: `note:${n.id}`,
        kind: "note",
        title: n.title || "Untitled note",
        detail: n.preview.split("\n").find((line) => line.trim())?.trim() || "Note",
        part: noteMentionPart(n),
      }));
    const taskRows: Row[] = tasks.tasks
      .filter((t) => matches(`${t.key} ${t.title}`))
      .sort((a, b) => {
        const closed = (s: string) => Number(s === "done" || s === "canceled");
        return closed(a.status) - closed(b.status);
      })
      .map((t) => ({ id: `task:${t.id}`, kind: "task", title: t.title || "Untitled task", detail: t.key, part: taskMentionPart(t) }));
    const fileRows: Row[] = files.map((path) => ({ id: `file:${path}`, kind: "file", title: path, detail: "Project file", part: { type: "file_mention", path } }));
    const projectRows: Row[] = projectLists.projects
      .filter((p) => p.id !== projectId && !isFreeChatProject(p.id) && matches(`${p.name} ${p.path}`))
      .map((p) => ({ id: `project:${p.id}`, kind: "project" as const, title: p.name, detail: p.path, part: projectMentionPart(p) }));
    const modelCatalog = (app.providers ?? []).flatMap((status) =>
      status.available
        ? (status.models ?? []).map((model) => ({
            kind: status.kind,
            instance: status.instances[0] ?? "default",
            model: model.id,
            displayName: model.display_name || model.id,
            providerLabel: model.provider ? `${status.display_name} · ${model.provider}` : status.display_name,
            isDefault: !!model.is_default,
          }))
        : [],
    );
    const nameCounts = new Map<string, number>();
    for (const model of modelCatalog) {
      nameCounts.set(model.displayName.toLowerCase(), (nameCounts.get(model.displayName.toLowerCase()) ?? 0) + 1);
      nameCounts.set(model.model.toLowerCase(), (nameCounts.get(model.model.toLowerCase()) ?? 0) + 1);
    }
    const modelRows: Row[] = modelCatalog
      .filter((model) => matches(`${model.displayName} ${model.model} ${model.providerLabel}`))
      .sort((a, b) => Number(b.kind === provider) - Number(a.kind === provider) || Number(b.isDefault) - Number(a.isDefault) || a.displayName.localeCompare(b.displayName))
      .map((model) => {
        const ambiguous = (nameCounts.get(model.displayName.toLowerCase()) ?? 0) > 1 || (nameCounts.get(model.model.toLowerCase()) ?? 0) > 1;
        const label = ambiguous ? `${model.displayName} · ${providerDisplayName(model.kind)}` : model.displayName;
        return {
          id: `model:${model.kind}:${model.instance}:${model.model}`,
          kind: "model" as const,
          title: model.displayName,
          detail: model.providerLabel,
          part: modelMentionPart({ kind: model.kind, instance: model.instance, model: model.model, label }),
        };
      });
    const plugins: Row[] = rankSkillMatches(
      skills.filter((s) => s.scope === "plugin"),
      parsed.term,
    ).map((s) => ({ id: s.path, kind: "plugin", title: s.display_name || s.name, detail: "Plugin", part: capabilityPart(s) }));
    // The draft's own attachments lead the list, as on the desktop; a kind
    // filter or a typed prefix (`@file:`) is about other kinds, so they
    // only stand under All.
    const attachmentRows: Row[] =
      kind === null
        ? attachmentMentionRows(attachments, matches).map((mention) => ({
            id: `attachment:${mention.label}`,
            kind: "attachment" as const,
            title: `@${mention.label}`,
            detail: mention.name,
            attachmentLabel: mention.label,
            icon: mention.mediaType.startsWith("image/") ? ("photo" as const) : ("paperclip" as const),
          }))
        : [];
    return [
      ...attachmentRows,
      ...take(palRows, "pal"),
      ...take(threads, "thread"),
      ...take(noteRows, "note"),
      ...take(taskRows, "task"),
      ...take(fileRows, "file"),
      ...take(projectRows, "project"),
      ...take(modelRows, "model"),
      ...(kind === null || kind === ("plugin" as string) ? plugins.slice(0, kind === null ? PER_KIND : LIMIT) : []),
    ];
  }, [mention, hash, pulls, trigger.marker, trigger.query, actions, commands, attachments, skills, files, app.threads, app.providers, lists.projects, projectLists.projects, notes.notes, tasks.tasks, pals.pals, palMentionsSupported, kind, parsed.term, preparedTerm, threadId, projectId, provider]);
  useEffect(() => {
    if (mention && !loading && !skillsLoading && rows.length === 0 && trigger.query.endsWith(" ") && parsed.term.length > 0) {
      onEmptySpace?.();
    }
  }, [mention, loading, skillsLoading, rows.length, trigger.query, parsed.term, onEmptySpace]);
  return (
    <View
      style={{
        backgroundColor: colors.grouped,
        borderRadius: radius.lg,
        padding: 6,
        boxShadow: "0 4px 24px #00000020",
        borderWidth: 0.5,
        borderColor: colors.line,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingStart: space.sm }}>
        <View style={{ flex: 1 }}>
          {mention && !parsed.kind ? (
            <Segmented
              compact
              label="Mention"
              value={activeFilter}
              onChange={setFilter}
              options={[
                { value: "all", label: "All" },
                ...(palMentionsSupported ? [{ value: "pal" as const, label: "Pals" }] : []),
                { value: "thread", label: "Threads" },
                { value: "note", label: "Notes" },
                { value: "task", label: "Tasks" },
                { value: "file", label: "Files" },
                { value: "project", label: "Projects" },
                { value: "model", label: "Models" },
              ]}
            />
          ) : (
            <T variant="sectionHeader" tone="secondary">
              {hash ? pullLabels.title : mention ? `Mention a ${parsed.kind}` : trigger.marker === "/" ? "Commands and skills" : "Skills"}
            </T>
          )}
        </View>
        <IconButton name="xmark.circle" size={14} label="Dismiss suggestions" onPress={onDismiss} />
      </View>
      <EdgeFadeScroll keyboardShouldPersistTaps="always" style={{ maxHeight: 232, borderRadius: radius.md }}>
        {rows.length ? (
          <InsetGroup>
            {rows.map((row) => (
              <ListRow
                key={row.id}
                title={row.title}
                subtitle={row.detail}
                subtitleLines={1}
                mono={row.kind === "file" || row.kind === "action" || row.kind === "command" || row.kind === "attachment"}
                leading={row.leading ?? row.icon ?? ICONS[row.kind]}
                label={`${row.action ? "Run" : "Add"} ${row.title}`}
                onPress={() =>
                  row.action
                    ? onAction(row.action)
                    : row.attachmentLabel
                      ? onPickAttachment(row.attachmentLabel)
                      : row.part && onPick(row.part)
                }
              />
            ))}
          </InsetGroup>
        ) : (
          <T variant="footnote" tone="secondary" style={{ padding: space.md }}>
            {hash
              ? pullsLoading
                ? `${pullLabels.loading}…`
                : pullsError != null ? errorText(pullsError, `load ${pullNoun}`)
                : !projectId ? "Open a project chat to mention pull or merge requests." : `No ${pullNoun} match. Try a number or another word.`
              : error ||
                (skillsLoading && mention && provider === "codex"
                  ? "Checking Codex plugins and online apps…"
                  : loading || skillsLoading
                  ? "Loading suggestions…"
                  : !projectId && wantsFiles
                    ? "Choose a project to find files and skills."
                    : "No matches. Try another name.")}
          </T>
        )}
      </EdgeFadeScroll>
    </View>
  );
}

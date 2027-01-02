import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { Toggle } from "../src/ui/Toggle";
import { getDraft, setDraft, type DraftOptions } from "../src/state/draft";
import {
  type BranchInfo,
  type PermissionMode,
  type ProviderKind,
  type UserMessage,
} from "../src/state/protocol";
import {
  errorText,
  loadThread,
  refresh,
  rpc,
  startNewChat,
  supportsOptimisticCreate,
  useApp,
  useThreadConnection,
} from "../src/state/runtime";
import { optimisticThread } from "../../../packages/koko-client/src/newChat";
import { newThreadId } from "../src/state/ids";
import { emptyGroupDraft } from "../src/state/groups";
import { isGroupProject } from "../../../packages/koko-client/src/groups";
import { GroupWorkspace } from "../src/features/GroupWorkspace";
import {
  Button,
  ErrorBanner,
  Field,
  Group,
  Icon,
  Page,
  Row,
  T,
  Tap,
  styles,
} from "../src/ui/primitives";
import { ProviderMark } from "../src/ui/ProviderMark";
import { useMachineTarget } from "../src/state/machineTarget";
import { useProviders } from "../src/state/machineProviders";
import { providerMachine, threadProviderMachine } from "../src/state/providerSource";
import { useTheme } from "../src/ui/theme";
import { findModel, modelChoices } from "../../../packages/koko-client/src/models";
import { useLists } from "../src/state/useLists";
import {
  applyBranchReadFailure,
  applyBranchReadSuccess,
  beginBranchRead,
  branchSectionView,
  createBranchListState,
  shouldReloadBranchesOnOpen,
  type BranchListState,
} from "../src/state/branchListModel";
import { selectableProviders } from "../../../packages/koko-client/src/unifiedProviders";
import { useMachineAccounts } from "../src/state/accounts";

const permissions: { value: PermissionMode; title: string; detail: string }[] =
  [
    {
      value: "supervised",
      title: "Ask before acting",
      detail: "Review commands and edits before they run.",
    },
    {
      value: "accept-edits",
      title: "Allow edits",
      detail: "Approve file edits automatically; ask about commands.",
    },
    {
      value: "auto",
      title: "Automatic",
      detail: "Let the agent choose when to ask for approval.",
    },
    {
      value: "full-access",
      title: "Full access",
      detail: "Allow commands and edits without asking.",
    },
  ];
export default function Configure() {
  const { threadId, handoff } = useLocalSearchParams<{
    threadId?: string;
    handoff?: string;
  }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const thread = app.threads.find((t) => t.id === threadId);
  const [options, setOptions] = useState<DraftOptions>(() =>
    thread
      ? {
          projectId: thread.project_id,
          provider: thread.provider.kind,
          instance: thread.provider.instance,
          model: thread.model ?? "",
          effort: thread.effort ?? "",
          permission: thread.permission_mode,
          worktree: !!thread.worktree,
          baseBranch: "",
          ...emptyGroupDraft,
        }
      : getDraft(),
  );
  // Loading, loaded, and failed stay apart: a failed read is not an empty list.
  // The defaults hold the checked-out branch and the one remembered for this
  // project: a new chat opens on the remembered one.
  const [branchList, setBranchList] = useState<BranchListState<BranchInfo>>(() =>
    createBranchListState(options.projectId),
  );
  const branchListRef = useRef(branchList);
  const branches = branchList.branches;
  const branchDefaults = branchList.defaults;
  const branchView = branchSectionView(branchList);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [section, setSection] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const project = lists.projects.find((p) => p.id === options.projectId);
  // A new thread's agents are those of the machine it will run on (`state/machineTarget.ts`); an open thread keeps its own.
  const target = useMachineTarget(threadId ? undefined : project);
  const connection = useThreadConnection(threadId);
  const providerSource = threadId ? threadProviderMachine(connection) : providerMachine(target);
  const listed = useProviders(providerSource);
  const accountSummaries = useMachineAccounts(providerSource);
  const providers = selectableProviders(listed, thread && !handoff ? thread.provider.kind : null);
  const provider = providers.find((p) => p.kind === options.provider);
  const { models: visibleModels, customId } = modelChoices(
    provider?.models ?? [],
    options.model,
    modelQuery,
  );
  const patch = (value: Partial<DraftOptions>) => {
    setOptions((p) => ({ ...p, ...value }));
  };
  const loadBranches = useCallback((projectId: string) => {
    const begun = beginBranchRead(branchListRef.current, projectId);
    if (!begun.started) return;
    branchListRef.current = begun.state;
    setBranchList(begun.state);
    const { generation } = begun.state;
    void rpc("git.branches", { project_id: projectId })
      .then((r) => {
        branchListRef.current = applyBranchReadSuccess(
          branchListRef.current,
          generation,
          projectId,
          r.branches,
          { current: r.current, remembered: r.remembered },
        );
        setBranchList(branchListRef.current);
      })
      .catch(() => {
        // Plain failed state only, never the raw transport error.
        branchListRef.current = applyBranchReadFailure(branchListRef.current, generation, projectId);
        setBranchList(branchListRef.current);
      });
  }, []);
  useEffect(() => {
    if (options.projectId && !threadId && !isGroupProject(project))
      loadBranches(options.projectId);
    // project only gates group projects; the read itself keys on the project id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.projectId, threadId, loadBranches]);
  function chooseProvider(kind: ProviderKind) {
    const next = providers.find((p) => p.kind === kind);
    if (!next?.available) return;
    setModelQuery("");
    patch({
      provider: kind,
      instance: next.instances[0] ?? "default",
      model: "",
      effort: "",
      permission: next.supported_permission_modes.includes(options.permission)
        ? options.permission
        : (next.supported_permission_modes[0] ?? "supervised"),
    });
    void Haptics.selectionAsync();
  }
  async function save() {
    setBusy(true);
    setError("");
    try {
      if (threadId && handoff) {
        const source = await rpc("threads.get", { thread_id: threadId });
        const transcript = source.transcript
          .flatMap((e) =>
            e.role === "user"
              ? [
                  `User: ${e.message.parts.map((p) => (p.type === "text" ? p.text : p.type === "file_mention" ? `@${p.path}` : `[${p.type}]`)).join("\n")}`,
                ]
              : e.role === "assistant" && e.text
                ? [`Assistant: ${e.text}`]
                : [],
          )
          .join("\n\n");
        const message: UserMessage = {
          parts: [
            {
              type: "text",
              text: `Continue this coding session from the conversation below. Read the project before acting and preserve completed work.\n\n${transcript}`,
            },
          ],
        };
        const provider = { kind: options.provider, instance: options.instance };
        const params = {
          project_id: options.projectId,
          provider,
          permission_mode: options.permission,
          model: options.model || undefined,
          effort: options.effort || undefined,
        };
        if (!supportsOptimisticCreate()) {
          // An older daemon names the thread itself: wait for it, then open that thread.
          const created = await rpc("threads.create", { ...params, message });
          void refresh();
          router.dismiss();
          router.push({ pathname: "/thread/[id]", params: { id: created.id } });
          return;
        }
        // Optimistic, as from Home: the new thread opens now and the daemon makes it behind it.
        const createdId = newThreadId();
        startNewChat(
          {
            threadId: createdId,
            messageId: newThreadId(),
            message,
            worktree: false,
            thread: optimisticThread({
              id: createdId,
              projectId: options.projectId,
              provider,
              model: options.model || null,
              effort: options.effort || null,
              permissionMode: options.permission,
              message,
              title: thread ? `${thread.title} (handoff)` : undefined,
            }),
          },
          (first, messageId) => rpc("threads.create", { ...params, message: first, thread_id: createdId, message_id: messageId }),
          { seed: true },
        );
        router.dismiss();
        router.push({ pathname: "/thread/[id]", params: { id: createdId } });
      } else if (threadId) {
        await rpc("threads.update", {
          thread_id: threadId,
          ...(options.model !== (thread?.model ?? "")
            ? { model: options.model }
            : {}),
          ...(options.effort !== (thread?.effort ?? "")
            ? { effort: options.effort }
            : {}),
          ...(options.permission !== thread?.permission_mode
            ? { permission_mode: options.permission }
            : {}),
        });
        await Promise.all([refresh(), loadThread(threadId)]);
        router.back();
      } else {
        setDraft(options);
        router.back();
      }
    } catch (e) {
      setError(errorText(e, "save your changes"));
    } finally {
      setBusy(false);
    }
  }
  const choose = (
    title: string,
    value: string,
    selected: boolean,
    onPress: () => void,
    detail?: string,
  ) => (
    <Tap
      key={value}
      label={title}
      selected={selected}
      onPress={onPress}
      style={[
        styles.spread,
        {
          padding: 14,
          borderRadius: 15,
          backgroundColor: selected ? colors.raised : undefined,
        },
      ]}
    >
      <View style={{ flex: 1, gap: 3 }}>
        <T variant="label">{title}</T>
        {detail && (
          <T variant="footnote" tone="secondary">
            {detail}
          </T>
        )}
      </View>
      {selected && <Icon name="checkmark" size={16} color={colors.accent} />}
    </Tap>
  );
  return (
    <Page>
      {!threadId && (
        <Group title="Project">
          <Row
            title={project?.name ?? "Choose a project"}
            icon="folder"
            onPress={() => setSection(section === "project" ? "" : "project")}
          />
          {section === "project" &&
            lists.projects.map((p) =>
              choose(
                p.name,
                p.id,
                p.id === options.projectId,
                () => {
                  patch({ projectId: p.id, baseBranch: "" });
                  setSection("");
                },
                p.path,
              ),
            )}
          {!lists.projects.length && (
            <Button onPress={() => router.push("/projects")}>
              Add a project
            </Button>
          )}
        </Group>
      )}
      <Group title={handoff ? "Hand off to" : "Agent"}>
        {providers.flatMap((p) => {
          if (p.kind === "acp") {
            const acpEntries = accountSummaries.filter((a) => a.provider.kind === "acp" && a.provider.instance !== "default");
            return acpEntries.map((a) => {
              const selected = options.provider === "acp" && options.instance === a.provider.instance;
              return (
                <Tap
                  key={`acp:${a.provider.instance}`}
                  label={`${a.name}${p.available ? "" : ", unavailable"}`}
                  disabled={!p.available || (!!threadId && !handoff && !selected)}
                  onPress={() => {
                    if (!p.available) return;
                    setModelQuery("");
                    patch({
                      provider: "acp",
                      instance: a.provider.instance,
                      model: "",
                      effort: "",
                      permission: p.supported_permission_modes.includes(options.permission)
                        ? options.permission
                        : (p.supported_permission_modes[0] ?? "supervised"),
                    });
                    void Haptics.selectionAsync();
                  }}
                  style={[
                    styles.spread,
                    {
                      padding: 14,
                      borderRadius: 15,
                      backgroundColor: selected ? colors.raised : undefined,
                    },
                  ]}
                >
                  <View style={[styles.line, { flex: 1 }]}>
                    <ProviderMark kind={p.kind} size={22} />
                    <View style={{ flex: 1 }}>
                      <T variant="label">{a.name}</T>
                      {!p.available && (
                        <T variant="footnote" tone="secondary">
                          Set up this agent on your computer.
                        </T>
                      )}
                    </View>
                  </View>
                  {selected && <Icon name="checkmark" size={16} />}
                </Tap>
              );
            });
          }
          return [(
            <Tap
              key={p.kind}
              label={`${p.display_name}${p.available ? "" : ", unavailable"}`}
              disabled={
                !p.available ||
                (!!threadId && !handoff && p.kind !== options.provider)
              }
              onPress={() => chooseProvider(p.kind)}
              style={[
                styles.spread,
                {
                  padding: 14,
                  borderRadius: 15,
                  backgroundColor:
                    p.kind === options.provider ? colors.raised : undefined,
                },
              ]}
            >
              <View style={[styles.line, { flex: 1 }]}>
                <ProviderMark kind={p.kind} size={22} />
                <View style={{ flex: 1 }}>
                  <T variant="label">{p.display_name}</T>
                  {!p.available && (
                    <T variant="footnote" tone="secondary">
                      Set up this agent on your computer.
                    </T>
                  )}
                </View>
              </View>
              {p.kind === options.provider && <Icon name="checkmark" size={16} />}
            </Tap>
          )];
        })}
      </Group>
      {provider?.kind !== "acp" && (provider?.instances.length ?? 0) > 1 && (
        <Group title="Account">
          {provider!.instances.map((instance) =>
            choose(instance, instance, options.instance === instance, () =>
              patch({ instance }),
            ),
          )}
        </Group>
      )}
      <Group title="Model">
        <Row
          title={
            findModel(provider?.models ?? [], options.model)
              ?.display_name ??
            (options.model || "Agent default")
          }
          onPress={() => setSection(section === "model" ? "" : "model")}
        />
        {section === "model" && (
          <>
            <Field
              label="Find or enter a model"
              placeholder="Search models or enter an exact ID"
              value={modelQuery}
              onChangeText={setModelQuery}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              returnKeyType="search"
            />
            {!visibleModels.length && !customId && (
              <T variant="footnote" tone="secondary">
                No models match your search.
              </T>
            )}
            {visibleModels.map((m) =>
              choose(m.display_name, m.id, (findModel(provider?.models ?? [], options.model)?.id ?? options.model) === m.id, () =>
                patch({
                  model: m.id,
                  ...(!m.custom &&
                  (!thread || handoff || provider?.supports_effort_switch)
                    ? { effort: m.default_effort ?? "" }
                    : {}),
                }),
              ),
            )}
            {customId &&
              choose(
                `Use “${customId}”`,
                "custom-model",
                false,
                () => {
                  patch({ model: customId });
                  setModelQuery("");
                },
                "Custom model ID",
              )}
          </>
        )}
      </Group>
      <Group title="Reasoning effort">
        {choose("Agent default", "default-effort", !options.effort, () =>
          patch({ effort: "" }),
        )}
        {(
          findModel(provider?.models ?? [], options.model)?.efforts ??
          provider?.supported_efforts ??
          []
        ).map((e) =>
          choose(
            e.charAt(0).toUpperCase() + e.slice(1),
            e,
            options.effort === e,
            () => patch({ effort: e }),
          ),
        )}
      </Group>
      <Group title="Permissions">
        {permissions
          .filter((p) => provider?.supported_permission_modes.includes(p.value))
          .map((p) =>
            choose(
              p.title,
              p.value,
              options.permission === p.value,
              () => patch({ permission: p.value }),
              p.detail,
            ),
          )}
      </Group>
      {!threadId && project && isGroupProject(project) && (
        <GroupWorkspace project={project} options={options} patch={patch} />
      )}
      {!threadId && project?.is_git && !isGroupProject(project) && (
        <Group title="Workspace">
          <Row
            title="Use a worktree"
            detail="Keep this thread’s changes in a separate checkout."
            trailing={
              <Toggle
                accessibilityLabel="Use a worktree"
                value={options.worktree}
                onValueChange={(worktree) => patch({ worktree })}
                trackColor={{ true: colors.accent }}
              />
            }
          />
          <Row
            title="Base branch"
            detail={options.baseBranch || branchDefaults.remembered || branchDefaults.current || "Current branch"}
            onPress={() => {
              if (section !== "branch" && shouldReloadBranchesOnOpen(branchListRef.current))
                loadBranches(options.projectId);
              setSection(section === "branch" ? "" : "branch");
            }}
          />
          {section === "branch" && (
            <>
              {choose(
                branchDefaults.current ? `Current branch (${branchDefaults.current})` : "Current branch",
                "current",
                !!branchDefaults.current && options.baseBranch === branchDefaults.current,
                () => {
                  // Picking the current branch is a pick too: it is remembered.
                  patch({ baseBranch: branchDefaults.current ?? "" });
                  setSection("");
                },
              )}
              {branchView.label && (
                <View style={[styles.spread, { padding: 14 }]}>
                  <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
                    {branchView.label}
                  </T>
                  {branchView.retry && (
                    <Button
                      role="plain"
                      size="small"
                      label="Retry loading branches"
                      onPress={() => loadBranches(options.projectId)}
                    >
                      Retry
                    </Button>
                  )}
                </View>
              )}
              {branches.map((b) =>
                choose(b.name, b.name, b.name === (options.baseBranch || branchDefaults.remembered || branchDefaults.current), () => {
                  patch({ baseBranch: b.name });
                  setSection("");
                }),
              )}
            </>
          )}
        </Group>
      )}
      <ErrorBanner error={error} />
      <Button role="prominent"
        onPress={() => void save()}
        busy={busy}
        disabled={!provider?.available || !project}
      >
        {handoff ? "Hand off conversation" : "Save setup"}
      </Button>
    </Page>
  );
}

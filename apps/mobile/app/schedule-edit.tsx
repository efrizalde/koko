// The schedule editor (#732): create, edit, approve, move and delete a schedule from the phone.
// Name and prompt, timing (Days, Hours, Once, after-finish, cron) with a debounced next-runs
// preview from the keeper, and computer, project, agent, model, permission, thread, missed-run
// and time-zone pickers. The form is dirty against the copy it opened from: leaving asks before
// discarding, an outside change is followed only while untouched, a deleted schedule shows an
// empty state, and an away keeper (or a repository-kept schedule) is read-only. Save sits in a
// bottom bar, enabled only when dirty. Past runs list outcome, reason and the thread each started.
// An agent proposal waiting for approval (#770) opens as a review card instead: name, timing,
// the prompt as a quote, computer and model chips, the rest behind Details, and Approve, Edit
// and Decline together. Edit swaps in this form; saving returns to the card, never approving.
import { router, Stack, useFocusEffect, useLocalSearchParams, usePreventRemove } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { onlyFullAccess } from "../../../packages/koko-client/src/permissionModes";
import { scheduleTemplate, type ScheduleTemplate } from "../../../packages/koko-client/src/scheduleTemplates";
import { useProviders } from "../src/state/machineProviders";
import { isOutcomeUnknown, NETWORK_FEATURES, type PermissionMode, type ScheduleDraft, type ScheduleRun, type ScheduleSessionsOnDelete, type ScheduleTiming } from "../src/state/protocol";
import { machineHub, problemFor, useApp, useMachineView } from "../src/state/runtime";
import {
  approveSchedule,
  createSchedule,
  deleteSchedule,
  loadScheduleRuns,
  loadSchedules,
  machineStaysOn,
  markScheduleSeen,
  moveSchedule,
  previewSchedule,
  runScheduleNow,
  saveSchedule,
  scheduleMachines,
  setScheduleEnabled,
  useScheduleList,
  watchSchedules,
  type ScheduleMachine,
} from "../src/state/schedules";
import {
  applyTemplate,
  approvalHash,
  choiceOf,
  daysOf,
  draftOfSchedule,
  effectiveZone,
  followExternal,
  followZoneLabel,
  isDirty,
  keeperSummary,
  linkDraft,
  MISSED_LABELS,
  missedDefault,
  moveOfferTarget,
  newDraft,
  nextRunsLine,
  onceFromParts,
  onceParts,
  PERMISSION_LABELS,
  previewState,
  proposalChangedSinceReview,
  projectCopyOn,
  runOutcomeLabel,
  THREAD_POLICY_LABELS,
  TIMING_CHOICES,
  timingForChoice,
  toggleDay,
  validateDraft,
  zoneChoices,
  zoneRowValue,
  type EditorProject,
  type MoveCandidate,
  type TimingChoice,
} from "../src/state/scheduleEditorModel";
import { cleanupNote, clockLabel, runHistoryLine, timingLine, waitingProposal, whenLabel, zoneLabel, type ListedSchedule } from "../src/state/schedulesModel";
import { Alert } from "../src/ui/Alert";
import { haptics } from "../src/ui/haptics";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../src/ui/List";
import type { MenuItem } from "../src/ui/menuModel";
import { Button, Empty, ErrorBanner, Field, Icon, T, Tap } from "../src/ui/primitives";
import { showToast } from "../src/ui/Toast";
import { Toggle } from "../src/ui/Toggle";
import { radius, space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";
import { selectableProviders } from "../../../packages/koko-client/src/unifiedProviders";
import { findModel } from "../../../packages/koko-client/src/models";

const PHONE_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
})();
const DAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ALL_PERMISSIONS: PermissionMode[] = ["supervised", "accept-edits", "auto", "full-access"];

export default function ScheduleEditScreen() {
  const { id, holder, template: templateId, draft: linkDraftRaw } = useLocalSearchParams<{ id?: string; holder?: string; template?: string; draft?: string }>();
  const view = useMachineView();
  const list = useScheduleList();
  const machines = useMemo(() => scheduleMachines(), [view]);
  const reachable = machines.map((m) => `${m.machineId}:${m.offline ? 0 : 1}`).join();
  useFocusEffect(
    useCallback(() => {
      const machinesNow = scheduleMachines();
      void loadSchedules(machinesNow);
      // A proposal revised while its card is open (#770) updates the card in
      // place, so the old text is never approved unseen.
      return watchSchedules(machinesNow);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [reachable]),
  );
  const schedule = id
    ? list.schedules.find((s) => s.id === id && (!holder || s.holder === holder))
    : undefined;
  const projects: EditorProject[] = useMemo(
    () =>
      view.projects
        .map((logical) => ({
          key: logical.key,
          name: logical.primary.project.name,
          instances: logical.instances
            .filter((i) => i.project.id !== "00000000-0000-0000-0000-000000000000")
            .map((i) => ({ machineId: i.machineId, projectId: i.project.id })),
        }))
        .filter((p) => p.instances.length > 0),
    [view.projects],
  );
  if (id && !schedule) {
    return (
      <View style={{ flex: 1 }}>
        <Stack.Screen options={{ title: "Schedule" }} />
        {list.loaded ? (
          <Empty
            icon="calendar"
            title="This schedule was deleted"
            detail="It is no longer on the computer that kept it. Threads its runs started are still there."
            action={<Button onPress={() => router.back()}>Back to schedules</Button>}
          />
        ) : (
          <Working label="Loading schedule" />
        )}
      </View>
    );
  }
  // A draft carried by a link opens sanitized and unarmed (#732); it wins over a template id.
  const template = schedule || linkDraftRaw ? undefined : scheduleTemplate(templateId);
  return (
    <EditorForm
      key={schedule ? `${schedule.holder}/${schedule.id}` : linkDraftRaw ? `new-link-${linkDraftRaw}` : `new-${template?.id ?? "blank"}`}
      schedule={schedule ?? null}
      template={template}
      linkDraftRaw={schedule ? undefined : linkDraftRaw}
      machines={machines}
      zones={list.zones}
      projects={projects}
    />
  );
}

function EditorForm({
  schedule,
  template,
  linkDraftRaw,
  machines,
  zones,
  projects,
}: {
  schedule: ListedSchedule | null;
  /** A starter template prefilled unsaved (#301); the baseline stays blank, so it saves as-is. */
  template?: ScheduleTemplate;
  /** A draft carried by a link (#732), sanitized over the blank draft and never armed. */
  linkDraftRaw?: string;
  machines: ScheduleMachine[];
  zones: Record<string, string>;
  projects: EditorProject[];
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const app = useApp();
  const creating = !schedule;
  const keeperName = schedule ? (machines.find((m) => m.machineId === schedule.holder)?.name ?? "its computer") : "";
  const primaryId = machineHub().primaryMachineId;
  const firstKeeper = machines.find((m) => !m.offline) ?? machines[0];

  const initial = (): ScheduleDraft => {
    if (schedule) return draftOfSchedule(schedule, keeperName);
    const keeper = firstKeeper;
    const projectId = keeper
      ? (projects.find((p) => p.instances.some((i) => i.machineId === keeper.machineId))?.instances.find(
          (i) => i.machineId === keeper.machineId,
        )?.projectId ?? "")
      : "";
    return newDraft({
      projectId,
      provider: { kind: "claude-code", instance: "default" },
      machine: keeper
        ? { kind: "fixed", machine_id: keeper.machineId, name: keeper.name }
        : { kind: "any" },
      // Empty follows the keeper (#732): its zone is named from presence, never the phone's by default.
      timeZone: "",
    });
  };
  const [draft, setDraft] = useState<ScheduleDraft>(() => (linkDraftRaw ? linkDraft(linkDraftRaw, initial()) : template ? applyTemplate(initial(), template) : initial()));
  // The baseline is the blank (or saved) draft, never the template prefill: a template starts dirty.
  const [baseline, setBaseline] = useState<ScheduleDraft>(initial);
  const [choice, setChoice] = useState<TimingChoice>(() => choiceOf(draft.timing));
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [leaving, setLeaving] = useState(false);
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null);
  const [olderRunsExist, setOlderRunsExist] = useState(false);
  const [preview, setPreview] = useState<{ times: string[]; error?: string | null } | null>(null);
  const [staysOn, setStaysOn] = useState<Record<string, boolean>>({});
  const computerChanged = useRef(false);
  const dirty = isDirty(draft, baseline);
  const unavailable = !!schedule?.unavailable;
  const repoLocked = !!schedule?.repo;
  const readOnly = unavailable || repoLocked;
  // A finished one-time schedule's removal date (#1523), under its timing.
  const cleanup = schedule ? cleanupNote(schedule) : null;
  const hash = schedule ? approvalHash(schedule) : null;
  // An agent's proposal waiting for approval (#770): Approve and Decline are the actions,
  // never Run now or Pause, until a person approves exactly what is shown.
  const proposalWaiting = schedule ? waitingProposal(schedule) : false;
  const proposalRevised = proposalWaiting && !!schedule?.proposal?.approved_hash;
  // The review card comes first (#770); Edit swaps in this form, and saving
  // returns to the card with the edited draft, still waiting for approval.
  const [editingProposal, setEditingProposal] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [reviewedHash, setReviewedHash] = useState(() => schedule?.proposal?.content_hash ?? "");
  const showProposalCard = proposalWaiting && !editingProposal;
  const changedSinceReview = schedule ? proposalChangedSinceReview(reviewedHash, schedule) : false;

  // The machine that will keep the timer once saved, and the one that runs it.
  const keeperTarget =
    draft.machine.kind === "fixed" ? draft.machine.machine_id : (schedule?.holder ?? primaryId ?? firstKeeper?.machineId ?? "");
  const keeperMachine = machines.find((m) => m.machineId === keeperTarget);
  const keeperDisplayName = keeperMachine?.name ?? keeperName;
  // Presence first, so an away keeper's zone is named before its list has loaded (#732); the
  // list result's zone covers a keeper whose presence has not said yet.
  const keeperZone = keeperMachine?.timeZone ?? zones[keeperTarget] ?? "";
  const draftZone = effectiveZone(draft.time_zone, keeperZone);
  const runningId = draft.machine.kind === "fixed" ? draft.machine.machine_id : keeperTarget;
  const runningMachine = machines.find((m) => m.machineId === runningId);
  const fromHook = useProviders(runningId ? { machineId: runningId, reachable: !runningMachine?.offline } : undefined);
  const providers = runningId === primaryId && app.providers.length ? app.providers : fromHook;
  const available = useMemo(
    () => selectableProviders(providers).filter((p) => p.available && p.kind !== "acp"),
    [providers],
  );
  const providerStatus = available.find((p) => p.kind === draft.provider.kind);
  const models = providerStatus?.models ?? [];
  const permission: PermissionMode = onlyFullAccess(providerStatus ?? draft.provider.kind)
    ? "full-access"
    : (draft.permission_mode ?? "supervised");
  const permissionModes = providerStatus?.supported_permission_modes?.length
    ? providerStatus.supported_permission_modes
    : ALL_PERMISSIONS;

  const patch = useCallback(
    (next: Partial<ScheduleDraft>) => {
      if (readOnly) return;
      setError("");
      setDraft((d) => ({ ...d, ...next }));
    },
    [readOnly],
  );

  // Defaults that arrive after the form opens (the agent list, the project list) fill an untouched
  // new form without making it dirty.
  useEffect(() => {
    if (!creating) return;
    let next = draft;
    if (!next.project_id && keeperTarget) {
      const projectId = projects
        .find((p) => p.instances.some((i) => i.machineId === keeperTarget))
        ?.instances.find((i) => i.machineId === keeperTarget)?.projectId;
      if (projectId) next = { ...next, project_id: projectId };
    }
    if (available.length && !available.some((p) => p.kind === next.provider.kind)) {
      const first = available[0]!;
      next = {
        ...next,
        provider: { kind: first.kind, instance: "default" },
        model: null,
        effort: null,
        permission_mode: onlyFullAccess(first) ? "full-access" : next.permission_mode,
      };
    }
    if (next !== draft) {
      if (!isDirty(draft, baseline)) setBaseline(next);
      setDraft(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creating, available.length, projects.length, keeperTarget, draft.project_id, draft.provider.kind]);

  // After the computer changes, an agent that machine does not have is swapped for one it does,
  // instead of saving a schedule that cannot start. An untouched edit never swaps on its own.
  useEffect(() => {
    if (!computerChanged.current || !available.length) return;
    if (available.some((p) => p.kind === draft.provider.kind)) return;
    const first = available[0]!;
    patch({
      provider: { kind: first.kind, instance: "default" },
      model: null,
      effort: null,
      permission_mode: onlyFullAccess(first) ? "full-access" : draft.permission_mode,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available, draft.provider.kind]);

  // An outside change replaces the form only while untouched; a dirty form keeps its edits.
  // The proposal revision is part of the stamp, so a revision landing while the
  // card is open refreshes its chips and details even if updated_at ties.
  const externalStamp = (s: ListedSchedule) =>
    `${s.updated_at}/${s.enabled}/${s.proposal?.revision ?? ""}/${s.proposal?.content_hash ?? ""}`;
  const seenExternal = useRef(schedule ? externalStamp(schedule) : "");
  useEffect(() => {
    if (!schedule) return;
    const stamp = externalStamp(schedule);
    if (stamp === seenExternal.current) return;
    seenExternal.current = stamp;
    const external = draftOfSchedule(schedule, keeperName);
    const followed = followExternal(draft, baseline, external);
    if (followed.followed) {
      setDraft(followed.draft);
      setBaseline(followed.baseline);
      setChoice(choiceOf(external.timing));
      setNotice("");
    } else {
      setNotice(`It changed on ${keeperName}. Your edits here are kept; saving overwrites that change.`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule?.updated_at, schedule?.enabled, schedule?.proposal?.revision, schedule?.proposal?.content_hash]);

  // Past runs, and clearing the unseen-failure count, once the keeper can be asked.
  useEffect(() => {
    if (!schedule || unavailable) return;
    let live = true;
    void loadScheduleRuns(schedule)
      .then((result) => {
        if (live) { setRuns(result.runs); setOlderRunsExist(!!result.older_runs_exist); }
      })
      .catch(() => {
        if (live) { setRuns([]); setOlderRunsExist(false); }
      });
    void markScheduleSeen(schedule).catch(() => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule?.id, schedule?.holder, unavailable]);

  // The next-runs preview, from the keeper. Cron edits debounce; the rest ask at once.
  const timingKey = JSON.stringify([draft.timing, draft.time_zone, keeperTarget]);
  useEffect(() => {
    if (!keeperTarget || machines.find((m) => m.machineId === keeperTarget)?.offline) {
      setPreview(null);
      return;
    }
    let live = true;
    const handle = setTimeout(
      () => {
        void previewSchedule(draft.timing, draft.time_zone, keeperTarget)
          .then((result) => {
            if (live) setPreview(result);
          })
          .catch(() => {
            if (live) setPreview(null);
          });
      },
      draft.timing.kind === "cron" ? 350 : 0,
    );
    return () => {
      live = false;
      clearTimeout(handle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timingKey]);

  // Which machines stay on, for the move offer when the keeper sleeps.
  useEffect(() => {
    if (!schedule || unavailable || dirty) return;
    let live = true;
    void Promise.all(
      machines
        .filter((m) => !m.offline)
        .map(async (m) => [m.machineId, await machineStaysOn(m.machineId)] as const),
    ).then((entries) => {
      if (live) setStaysOn(Object.fromEntries(entries));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule?.id, unavailable, dirty, reachableKey(machines)]);

  const candidates: MoveCandidate[] = machines.map((m) => ({
    machineId: m.machineId,
    name: m.name,
    offline: m.offline,
    keeps:
      m.machineId === primaryId ||
      !!machineHub()
        .connections()
        .find((c) => c.record.machineId === m.machineId)
        ?.features.has(NETWORK_FEATURES.schedulesHome),
    staysOn: !!staysOn[m.machineId],
  }));
  const offer =
    schedule && !dirty && !unavailable
      ? moveOfferTarget(schedule.holder, !!staysOn[schedule.holder], candidates)
      : null;

  // Leaving a dirty form asks first.
  const disablePrevention = useRef<() => void>(() => {});
  const disable = usePreventRemove(dirty && !leaving, () => {
    Alert.alert("Discard your changes?", "This schedule has unsaved changes.", [
      { text: "Keep editing", style: "cancel" },
      {
        text: "Discard",
        style: "destructive",
        onPress: () => {
          disablePrevention.current();
          setLeaving(true);
          router.back();
        },
      },
    ]);
  });
  disablePrevention.current = disable;

  const leave = () => {
    setLeaving(true);
    router.back();
  };

  const fail = (what: string, e: unknown) => {
    const problem = problemFor(e, what);
    setError(problem.body ? `${problem.title}. ${problem.body}` : problem.title);
  };

  const save = async () => {
    if (saving || readOnly || !dirty) return;
    const invalid = validateDraft(draft);
    if (invalid) return setError(invalid);
    const previewNow = previewState(preview, draft.timing);
    if (previewNow.kind === "error" || previewNow.kind === "past") return setError(previewNow.message);
    if (!keeperTarget) return setError("Connect a computer first, then make the schedule.");
    setSaving(true);
    setError("");
    try {
      const body: ScheduleDraft = { ...draft, name: draft.name.trim(), permission_mode: permission };
      // Unchanged Runs on stays as stored ("home" on the keeper is the keeper); only a real
      // computer change moves the timer.
      const sameMachine = schedule
        ? JSON.stringify(body.machine) === JSON.stringify(draftOfSchedule(schedule, keeperName).machine)
        : false;
      const stored: ScheduleDraft =
        schedule && sameMachine ? { ...body, machine: schedule.machine } : body;
      let savedProposalHash = "";
      if (!schedule) {
        await createSchedule(stored, keeperTarget);
        showToast("Schedule created");
      } else if (keeperTarget !== schedule.holder && body.machine.kind === "fixed") {
        const moved = await moveSchedule(schedule, keeperTarget, stored);
        savedProposalHash = moved.proposal?.content_hash ?? "";
        if (proposalWaiting) router.setParams({ holder: keeperTarget });
        showToast(`Moved to ${machines.find((m) => m.machineId === keeperTarget)?.name ?? "the other computer"}`);
      } else {
        const saved = await saveSchedule(schedule, stored);
        savedProposalHash = saved.proposal?.content_hash ?? "";
        showToast(proposalWaiting ? "Changes saved. Review the proposal, then approve it." : "Schedule saved");
      }
      haptics.success();
      if (proposalWaiting) {
        // Back to the card with the edited draft (#770): saving never approves.
        setDraft(body);
        setBaseline(body);
        setReviewedHash(savedProposalHash);
        setNotice("");
        setEditingProposal(false);
        setSaving(false);
      } else {
        leave();
      }
    } catch (e) {
      fail(schedule ? "save the schedule" : "create the schedule", e);
      setSaving(false);
    }
  };

  const act = async (what: string, label: string, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(label);
    setError("");
    try {
      await work();
    } catch (e) {
      fail(what, e);
    } finally {
      setBusy("");
    }
  };

  // Deleting asks what happens to the sessions this schedule created (#301), keep first as the
  // default. Only those threads are archived or deleted; a machine holding some that cannot be
  // reached refuses, the schedule stays, and the error below says so for another choice.
  const confirmDelete = () => {
    if (!schedule) return;
    const remove = (sessions: ScheduleSessionsOnDelete) =>
      void act("delete the schedule", "delete", async () => {
        const result = await deleteSchedule(schedule, sessions);
        const done =
          sessions === "archive" && result.archived
            ? `, ${result.archived} session${result.archived === 1 ? "" : "s"} archived`
            : sessions === "delete" && result.deleted
              ? `, ${result.deleted} session${result.deleted === 1 ? "" : "s"} deleted`
              : "";
        showToast(proposalWaiting ? `Proposal declined${done}` : `Schedule deleted${done}`);
        leave();
      });
    Alert.alert(
      proposalWaiting ? `Decline “${schedule.name}”?` : `Delete “${schedule.name}”?`,
      proposalWaiting
        ? "The proposal is deleted and will not run. Choose what happens to the threads its runs started; only those threads are touched, and deleting them cannot be undone."
        : "It will not run again. Choose what happens to the threads its runs started; only those threads are touched, and deleting them cannot be undone.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Keep its sessions", onPress: () => remove("keep") },
        { text: "Archive its sessions", onPress: () => remove("archive") },
        { text: "Delete its sessions", style: "destructive", onPress: () => remove("delete") },
      ],
    );
  };

  // Approve exactly the reviewed revision (#770). A stale hash is refused by
  // the keeper; the list reloads so the card shows the latest to review.
  const approveProposal = () => {
    if (!schedule || !hash || changedSinceReview || reviewedHash !== schedule.proposal?.content_hash) return;
    void act("approve the schedule", "approve", async () => {
      try {
        await approveSchedule(schedule, reviewedHash);
      } catch (e) {
        void loadSchedules(scheduleMachines());
        throw e;
      }
      showToast("Schedule approved");
      leave();
    });
  };

  const backToProposal = () => {
    if (!dirty) {
      setEditingProposal(false);
      return;
    }
    Alert.alert("Discard your changes?", "The proposal stays as it was.", [
      { text: "Keep editing", style: "cancel" },
      {
        text: "Discard",
        style: "destructive",
        onPress: () => {
          if (schedule) {
            const restored = draftOfSchedule(schedule, keeperName);
            setDraft(restored);
            setBaseline(restored);
            setChoice(choiceOf(restored.timing));
          }
          setEditingProposal(false);
        },
      },
    ]);
  };

  const chooseTiming = (next: TimingChoice) => {
    if (readOnly) return;
    setChoice(next);
    const timing = timingForChoice(next, draft.timing);
    patch({ timing, ...(creating ? { missed: missedDefault(next) } : {}) });
  };

  const chooseComputer = (machine: ScheduleDraft["machine"]) => {
    computerChanged.current = true;
    const target = machine.kind === "fixed" ? machine.machine_id : (schedule?.holder ?? primaryId ?? firstKeeper?.machineId ?? "");
    const remapped = target ? projectCopyOn(projects, draft.project_id, target) : null;
    const fallback = target
      ? projects.find((p) => p.instances.some((i) => i.machineId === target))?.instances.find(
          (i) => i.machineId === target,
        )?.projectId
      : undefined;
    patch({ machine, project_id: remapped ?? fallback ?? "" });
  };

  const computerValue =
    draft.machine.kind === "any"
      ? "Any computer"
      : draft.machine.kind === "fixed"
        ? (machines.find((m) => m.machineId === (draft.machine as { machine_id: string }).machine_id)?.name ??
          draft.machine.name)
        : keeperName || "This computer";
  const computerMenu: MenuItem[] = [
    ...machines.map((m) => ({
      title: m.name,
      subtitle: m.offline ? "Offline" : m.machineId === schedule?.holder ? "Keeps it now" : undefined,
      checked: draft.machine.kind === "fixed" && draft.machine.machine_id === m.machineId,
      onPress: () => chooseComputer({ kind: "fixed", machine_id: m.machineId, name: m.name }),
    })),
    {
      title: "Any computer",
      subtitle: "Runs on any online computer with the project",
      checked: draft.machine.kind === "any",
      onPress: () => chooseComputer({ kind: "any" }),
    },
  ];
  const projectChoices = projects
    .map((p) => ({ project: p, copy: p.instances.find((i) => i.machineId === keeperTarget) }))
    .filter((entry) => entry.copy);
  const projectValue =
    projectChoices.find((entry) => entry.copy!.projectId === draft.project_id)?.project.name ?? "Choose project";
  const agentValue = providerStatus?.display_name ?? draft.provider.kind;
  const modelValue = draft.model
    ? (findModel(models, draft.model)?.display_name ?? draft.model)
    : "Default model";
  const invalid = dirty ? validateDraft(draft) : null;
  const previewNow = previewState(preview, draft.timing);

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1, backgroundColor: colors.page }}
    >
      <Stack.Screen
        options={{
          title: creating ? "New schedule" : schedule.name,
          gestureEnabled: !dirty,
        }}
      />
      <ScrollView
        style={{ flex: 1 }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{ padding: space.lg, paddingBottom: space["2xl"], gap: space.md }}
      >
        {showProposalCard && schedule ? (
          <>
            {unavailable && (
              <Banner
                title={`${keeperName} is offline`}
                body={`This is its last known copy. You can approve it when ${keeperName} is back.`}
              />
            )}
            <View
              style={{
                backgroundColor: colors.surface,
                borderRadius: radius.lg,
                padding: space.lg,
                gap: space.md,
              }}
            >
              <View style={{ gap: 2 }}>
                <T variant="footnote" tone="secondary">
                  {proposalRevised ? "Schedule proposal · changed since approval" : "Schedule proposal"}
                </T>
                <T variant="title">{schedule.name}</T>
                <T variant="subhead" tone="secondary">
                  {timingLine(schedule, PHONE_ZONE)}
                </T>
              </View>
              {changedSinceReview && (
                <View style={{ gap: space.sm }}>
                  <Banner
                    title="Review the latest proposal"
                    body="It changed since this screen opened. Read it below, then approve that one."
                  />
                  <Button
                    onPress={() => setReviewedHash(schedule.proposal?.content_hash ?? "")}
                  >
                    Review latest
                  </Button>
                </View>
              )}
              <View style={{ backgroundColor: colors.raised, borderRadius: radius.md, padding: space.md, gap: space.xs }}>
                <T variant="footnote" tone="muted">
                  {schedule.script?.trim() ? "Script" : "Prompt"}
                </T>
                <T variant="subhead">{schedule.script?.trim() ? schedule.script : schedule.prompt}</T>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                <FactChip icon="laptopcomputer" label={computerValue} />
                <FactChip icon="cpu" label={draft.model ? modelValue : agentValue} />
              </View>
              <Tap
                label={detailsOpen ? "Hide details" : "Show details"}
                expanded={detailsOpen}
                feedback="highlight"
                onPress={() => setDetailsOpen((open) => !open)}
                style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.xs }}
              >
                <T variant="label" tone="accent">
                  Details
                </T>
                <Icon name={detailsOpen ? "chevron.up" : "chevron.down"} size={13} color={colors.accent} />
              </Tap>
              {detailsOpen && (
                <View style={{ gap: space.sm }}>
                  <DetailRow label="Project" value={projectValue} />
                  <DetailRow
                    label="Permissions"
                    value={PERMISSION_LABELS[permission]}
                    tone={permission === "full-access" ? "negative" : permission === "supervised" ? undefined : "warning"}
                  />
                  <DetailRow label="Each run" value={THREAD_POLICY_LABELS[draft.thread_policy]} />
                  {draft.thread_policy === "continue" && (
                    <DetailRow label="If busy" value={(draft.delivery ?? "queue") === "queue" ? "Queue" : "Steer or start"} />
                  )}
                  <DetailRow label="If it can't run" value={MISSED_LABELS[draft.missed]} />
                  <DetailRow label="Time zone" value={zoneRowValue(draft.time_zone, keeperDisplayName, keeperZone)} />
                </View>
              )}
              <T variant="footnote" tone="secondary">
                {proposalRevised
                  ? "It changed since you approved it, so it is paused. It runs again only after you approve exactly what it does and when now."
                  : "It runs only after you approve exactly what it does and when."}
              </T>
            </View>
            <View style={{ flexDirection: "row", gap: space.md }}>
              <View style={{ flex: 1 }}>
                <Button
                  role="prominent"
                  busy={busy === "approve"}
                  disabled={!!busy || unavailable || changedSinceReview || !hash}
                  onPress={approveProposal}
                >
                  Approve
                </Button>
              </View>
              <View style={{ flex: 1 }}>
                <Button disabled={!!busy || unavailable} onPress={() => setEditingProposal(true)}>
                  Edit
                </Button>
              </View>
            </View>
            <Button role="destructive" busy={busy === "delete"} disabled={!!busy || unavailable} onPress={confirmDelete}>
              Decline proposal
            </Button>
            <ErrorBanner error={error} />
          </>
        ) : (
          <>
        {creating && machines.length === 0 && (
          <Banner title="No computer connected" body="Connect a computer first; schedules are kept and run there." />
        )}
        {unavailable && (
          <Banner
            title={`${keeperName} is offline`}
            body={`This schedule is kept on ${keeperName}. This is its last known copy; you can change it when ${keeperName} is back.`}
          />
        )}
        {repoLocked && !unavailable && (
          <Banner
            title="Kept in the repository"
            body="Its settings follow the project file, so they are read-only here. Change the file on a computer."
          />
        )}
        {notice ? <Banner title="Changed elsewhere" body={notice} /> : null}
        {editingProposal && (
          <Button role="plain" disabled={!!busy || saving} onPress={backToProposal}>
            Back to proposal
          </Button>
        )}
        {schedule && hash && !unavailable && !proposalWaiting && (
          <View style={{ gap: space.sm }}>
            <Banner
              title="Shared schedule needs approval"
              body={
                dirty
                  ? "Save or discard your changes first, so what you approve is what is shown."
                  : "It runs only after you approve exactly what it does and when."
              }
            />
            <Button
              role="prominent"
              busy={busy === "approve"}
              disabled={dirty || !!busy}
              onPress={() =>
                void act("approve the schedule", "approve", async () => {
                  await approveSchedule(schedule, hash);
                  showToast("Schedule approved");
                })
              }
            >
              Approve
            </Button>
          </View>
        )}
        {offer && schedule && (
          <View style={{ gap: space.sm }}>
            <Banner
              title={`${offer.name} stays on`}
              body={`Move the timer there and it runs even while ${keeperName} sleeps.`}
            />
            <Button
              busy={busy === "move"}
              disabled={!!busy}
              onPress={() =>
                void act("move the schedule", "move", async () => {
                  await moveSchedule(schedule, offer.machineId);
                  router.setParams({ holder: offer.machineId });
                  showToast(`Moved to ${offer.name}`);
                })
              }
            >
              {`Move to ${offer.name}`}
            </Button>
          </View>
        )}

        <Field
          label="Name"
          placeholder={draft.prompt.split("\n").find((line) => line.trim())?.slice(0, 60) || "Schedule name"}
          value={draft.name}
          editable={!readOnly}
          onChangeText={(name) => patch({ name: name.replace(/\n/g, "") })}
          returnKeyType="next"
        />
        <Field
          label="What should the agent do each time?"
          placeholder="Check last night's runs and open an issue for each new failure"
          value={draft.prompt}
          editable={!readOnly}
          multiline
          onChangeText={(prompt) => patch({ prompt })}
          style={{ minHeight: 96, textAlignVertical: "top" }}
        />
        {draft.script?.trim() ? (
          <T variant="footnote" tone="muted">
            This schedule runs a script instead of a prompt. The script is kept as it is; edit it on a computer.
          </T>
        ) : null}

        <View>
          <SectionHeader title="When" />
          <InsetGroup>
            <View style={{ padding: space.lg, gap: space.md }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                {TIMING_CHOICES.map((option) => (
                  <Chip
                    key={option.value}
                    label={option.label}
                    selected={choice === option.value}
                    disabled={readOnly}
                    onPress={() => chooseTiming(option.value)}
                  />
                ))}
              </View>
              <TimingFields
                timing={draft.timing}
                readOnly={readOnly}
                onTiming={(timing) => patch({ timing })}
              />
              <View style={{ height: 1, backgroundColor: colors.line }} />
              {previewNow.kind === "times" ? (
                <T variant="subhead">{nextRunsLine(previewNow.times, whenLabel)}</T>
              ) : previewNow.kind === "loading" ? (
                <T variant="footnote" tone="muted">
                  {keeperTarget && machines.find((m) => m.machineId === keeperTarget)?.offline
                    ? "Next runs show when the computer is back."
                    : "Checking the next runs…"}
                </T>
              ) : (
                <T variant="footnote" tone="negative">
                  {previewNow.message}
                </T>
              )}
              <T variant="footnote" tone="muted">
                {keeperSummary({
                  machine: draft.machine,
                  missed: draft.missed,
                  runsOnName: runningMachine?.name ?? computerValue,
                  keeperName: keeperDisplayName,
                })}
              </T>
            </View>
          </InsetGroup>
          {cleanup ? <SectionFooter>{cleanup}</SectionFooter> : null}
        </View>

        <View>
          <SectionHeader title="Runs with" />
          <InsetGroup>
            <ListRow
              title="Computer"
              leading="laptopcomputer"
              value={computerValue}
              valueMenu={computerMenu}
              disabled={readOnly}
            />
            <ListRow
              title="Project"
              leading="folder"
              value={projectValue}
              disabled={readOnly}
              valueMenu={
                projectChoices.length
                  ? projectChoices.map((entry) => ({
                      title: entry.project.name,
                      checked: entry.copy!.projectId === draft.project_id,
                      onPress: () => patch({ project_id: entry.copy!.projectId }),
                    }))
                  : [{ title: "No projects on this computer", disabled: true }]
              }
            />
            <ListRow
              title="Agent"
              leading="person.2"
              value={agentValue}
              disabled={readOnly}
              valueMenu={
                available.length
                  ? available.map((p) => ({
                      title: p.display_name,
                      checked: p.kind === draft.provider.kind,
                      onPress: () =>
                        patch({
                          provider: { kind: p.kind, instance: p.kind === draft.provider.kind ? draft.provider.instance : "default" },
                          model: p.kind === draft.provider.kind ? draft.model : null,
                          effort: p.kind === draft.provider.kind ? draft.effort : null,
                          permission_mode: onlyFullAccess(p) ? "full-access" : draft.permission_mode,
                        }),
                    }))
                  : [{ title: `No agents read from ${runningMachine?.name ?? "the computer"} yet`, disabled: true }]
              }
            />
            <ListRow
              title="Model"
              leading="cpu"
              value={modelValue}
              disabled={readOnly}
              valueMenu={[
                {
                  title: "Default model",
                  checked: !draft.model,
                  onPress: () => patch({ model: null, effort: null }),
                },
                ...models.map((m) => ({
                  title: m.display_name,
                  subtitle: m.description ?? undefined,
                  checked: !!draft.model && findModel(models, draft.model) === m,
                  onPress: () =>
                    patch({
                      model: m.id,
                      effort: draft.effort && m.efforts?.includes(draft.effort) ? draft.effort : null,
                    }),
                })),
                ...(draft.model && !findModel(models, draft.model)
                  ? [{ title: draft.model, subtitle: "Saved model", checked: true, disabled: true }]
                  : []),
              ]}
            />
            <ListRow
              title="Permissions"
              leading="lock.shield"
              value={PERMISSION_LABELS[permission]}
              disabled={readOnly || permissionModes.length < 2}
              valueMenu={permissionModes.map((mode) => ({
                title: PERMISSION_LABELS[mode],
                checked: permission === mode,
                onPress: () => patch({ permission_mode: mode }),
              }))}
            />
          </InsetGroup>
          <SectionFooter>
            {`Agent and model are read from ${runningMachine?.name ?? "the computer it runs on"}.`}
          </SectionFooter>
        </View>

        <View>
          <SectionHeader title="More options" />
          <InsetGroup>
            <ListRow
              title="Enabled"
              subtitle={draft.enabled ? timingLine({ ...draft, time_zone: draftZone }, PHONE_ZONE) : schedule?.paused_reason ?? "Paused; it will not run"}
              trailing={
                <Toggle
                  value={draft.enabled}
                  disabled={readOnly}
                  accessibilityLabel="Enabled"
                  onValueChange={(enabled) => patch({ enabled })}
                />
              }
            />
            <ListRow
              title="Each run"
              value={THREAD_POLICY_LABELS[draft.thread_policy]}
              disabled={readOnly}
              valueMenu={(Object.keys(THREAD_POLICY_LABELS) as ScheduleDraft["thread_policy"][]).map((policy) => ({
                title: THREAD_POLICY_LABELS[policy],
                checked: draft.thread_policy === policy,
                onPress: () => patch({ thread_policy: policy }),
              }))}
            />
            {draft.thread_policy === "continue" && (
              <ListRow
                title="If busy"
                value={(draft.delivery ?? "queue") === "queue" ? "Queue" : "Steer or start"}
                disabled={readOnly}
                valueMenu={[
                  {
                    title: "Queue",
                    subtitle: "Wait behind the turn in progress",
                    checked: (draft.delivery ?? "queue") === "queue",
                    onPress: () => patch({ delivery: "queue" }),
                  },
                  {
                    title: "Steer or start",
                    subtitle: "Join the running turn when it is safe",
                    checked: draft.delivery === "steer_or_start",
                    onPress: () => patch({ delivery: "steer_or_start" }),
                  },
                ]}
              />
            )}
            <ListRow
              title="If it can't run"
              value={MISSED_LABELS[draft.missed]}
              disabled={readOnly}
              valueMenu={(Object.keys(MISSED_LABELS) as ScheduleDraft["missed"][]).map((missed) => ({
                title: MISSED_LABELS[missed],
                subtitle:
                  missed === "run_once"
                    ? "Missed runs become one late run"
                    : "Wait for the next time instead",
                checked: draft.missed === missed,
                onPress: () => patch({ missed }),
              }))}
            />
            <ListRow
              title="Time zone"
              value={zoneRowValue(draft.time_zone, keeperDisplayName, keeperZone)}
              disabled={readOnly}
              valueMenu={[
                {
                  title: followZoneLabel(keeperDisplayName, keeperZone),
                  subtitle:
                    keeperZone && keeperZone !== PHONE_ZONE
                      ? `Follow ${keeperDisplayName || "the keeper"}; clock times are read there, not in this phone's zone (${zoneLabel(PHONE_ZONE)})`
                      : "Follow the computer that keeps it",
                  checked: !draft.time_zone,
                  onPress: () => patch({ time_zone: "" }),
                },
                ...zoneChoices(draft.time_zone, PHONE_ZONE, keeperZone).map((zone) => ({
                  title: zoneLabel(zone),
                  subtitle:
                    zone === keeperZone && zone === PHONE_ZONE
                      ? `${keeperDisplayName || "Keeper"} and this phone`
                      : zone === keeperZone
                        ? keeperDisplayName || "Keeper"
                        : zone === PHONE_ZONE
                          ? "This phone"
                          : undefined,
                  checked: draft.time_zone === zone,
                  onPress: () => patch({ time_zone: zone }),
                })),
              ]}
            />
          </InsetGroup>
          <SectionFooter>
            {draftZone && draftZone !== PHONE_ZONE
              ? `Clock times are read in ${zoneLabel(draftZone)}${!draft.time_zone && keeperDisplayName ? `, ${keeperDisplayName}'s zone` : ""}, not this phone's (${zoneLabel(PHONE_ZONE)}). Changing it moves when the schedule runs; it is never shifted for you.`
              : "Clock times are read in this zone. Changing it moves when the schedule runs; it is never shifted for you."}
          </SectionFooter>
        </View>

        {schedule && !unavailable && !hash && !proposalWaiting && (
          <View style={{ flexDirection: "row", gap: space.md }}>
            <View style={{ flex: 1 }}>
              <Button
                busy={busy === "run"}
                disabled={!!busy || dirty}
                onPress={() =>
                  void act("run the schedule", "run", async () => {
                    try {
                      const run = await runScheduleNow(schedule);
                      showToast(run.outcome === "starting" ? `${schedule.name} starting` : run.outcome === "started" ? `${schedule.name} started` : (run.reason ?? "The run didn't start"));
                    } catch (e) {
                      // Sent and unanswered (#497): outcome unknown, not a plain failure.
                      if (!isOutcomeUnknown(e)) throw e;
                      showToast(`${schedule.name}: outcome unknown. It may already be running; check the runs before running it again.`);
                    }
                    const result = await loadScheduleRuns(schedule).catch(() => null);
                    if (result) { setRuns(result.runs); setOlderRunsExist(!!result.older_runs_exist); }
                  })
                }
              >
                Run now
              </Button>
            </View>
            <View style={{ flex: 1 }}>
              <Button
                busy={busy === "pause"}
                disabled={!!busy || dirty}
                onPress={() =>
                  void act(schedule.enabled ? "pause the schedule" : "resume the schedule", "pause", async () => {
                    await setScheduleEnabled(schedule, !schedule.enabled);
                    showToast(schedule.enabled ? `${schedule.name} paused` : `${schedule.name} resumed`);
                  })
                }
              >
                {schedule.enabled ? "Pause" : "Resume"}
              </Button>
            </View>
          </View>
        )}
        {schedule && dirty && !unavailable && !hash && !proposalWaiting ? (
          <T variant="footnote" tone="muted">
            Save your changes before running or pausing it.
          </T>
        ) : null}

        {schedule && (
          <View>
            <SectionHeader title="Past runs" />
            <InsetGroup>
              {runs === null ? (
                <ListRow title={unavailable ? "Past runs show when the computer is back" : "Loading past runs…"} />
              ) : runs.length === 0 ? (
                <ListRow title="No runs yet" />
              ) : (
                runs.map((run) => (
                  <ListRow
                    key={run.id}
                    title={runOutcomeLabel(run)}
                    subtitle={runHistoryLine(run)}
                    subtitleLines={3}
                    leading={
                      run.outcome === "failed" ? (
                        <Icon name="exclamationmark.circle" size={20} color={colors.negative} />
                      ) : run.outcome === "succeeded" || run.outcome === "started" ? (
                        <Icon name="checkmark.circle.fill" size={20} color={colors.positive} />
                      ) : (
                        <Icon name="clock" size={20} color={colors.muted} />
                      )
                    }
                    chevron={!!run.thread_id}
                    onPress={
                      run.thread_id
                        ? () => router.push({ pathname: "/thread/[id]", params: { id: run.thread_id! } })
                        : undefined
                    }
                  />
                ))
              )}
            </InsetGroup>
            {runs && olderRunsExist ? (
              <SectionFooter>{`Showing the ${runs.length} most recent runs.`}</SectionFooter>
            ) : null}
          </View>
        )}

        {schedule && !unavailable && !proposalWaiting && (
          <Button role="destructive" busy={busy === "delete"} disabled={!!busy} onPress={confirmDelete}>
            Delete schedule
          </Button>
        )}
        <ErrorBanner error={error} />
          </>
        )}
      </ScrollView>

      {!showProposalCard && (
      <View
        style={{
          paddingHorizontal: space.lg,
          paddingTop: space.sm,
          paddingBottom: insets.bottom + space.sm,
          gap: space.xs,
          backgroundColor: colors.grouped,
          borderTopWidth: 1,
          borderTopColor: colors.line,
        }}
      >
        {dirty && invalid ? (
          <T variant="footnote" tone="negative">
            {invalid}
          </T>
        ) : null}
        <Button
          role="prominent"
          busy={saving}
          disabled={!dirty || readOnly || saving}
          onPress={() => void save()}
        >
          {creating ? "Create schedule" : "Save changes"}
        </Button>
      </View>
      )}
    </KeyboardAvoidingView>
  );
}

function reachableKey(machines: ScheduleMachine[]): string {
  return machines.map((m) => `${m.machineId}:${m.offline ? 0 : 1}`).join();
}

/** One quiet fact on the proposal card: the computer, the model. Not a control. */
function FactChip({ icon, label }: { icon: "laptopcomputer" | "cpu"; label: string }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        minHeight: 32,
        paddingHorizontal: space.md,
        borderRadius: radius.full,
        backgroundColor: colors.raised,
      }}
    >
      <Icon name={icon} size={15} color={colors.secondary} />
      <T variant="subhead" tone="secondary">
        {label}
      </T>
    </View>
  );
}

function DetailRow({ label, value, tone }: { label: string; value: string; tone?: "negative" | "warning" }) {
  return (
    <View style={{ flexDirection: "row", gap: space.md }}>
      <T variant="subhead" tone="muted" style={{ width: 112 }}>
        {label}
      </T>
      <T variant="subhead" tone={tone} style={{ flex: 1 }}>
        {value}
      </T>
    </View>
  );
}

function Banner({ title, body }: { title: string; body: string }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        backgroundColor: colors.warningSoft,
        borderRadius: radius.md,
        padding: space.lg,
        gap: 2,
      }}
    >
      <T variant="label">{title}</T>
      <T variant="footnote" tone="secondary">
        {body}
      </T>
    </View>
  );
}

function Chip({
  label,
  selected,
  disabled,
  onPress,
}: {
  label: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      selected={selected}
      disabled={disabled}
      feedback="highlight"
      onPress={() => {
        haptics.select();
        onPress();
      }}
      style={{
        minHeight: 36,
        paddingHorizontal: space.md,
        borderRadius: radius.full,
        backgroundColor: selected ? colors.prominent : colors.raised,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <T variant="subhead" tone={selected ? "onProminent" : "secondary"} style={selected ? { fontWeight: "600" } : undefined}>
        {label}
      </T>
    </Tap>
  );
}

/** A time of day as steppers around the value, so the picked time stays visible while it changes. */
function TimeField({
  time,
  readOnly,
  onTime,
}: {
  time: string;
  readOnly: boolean;
  onTime: (time: string) => void;
}) {
  const [hour, minute] = time.split(":").map(Number);
  const set = (h: number, m: number) => {
    const total = ((h * 60 + m) % 1440 + 1440) % 1440;
    onTime(`${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`);
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Stepper label="Hour earlier" disabled={readOnly} onPress={() => set((hour ?? 9) - 1, minute ?? 0)} text="−1h" />
      <View style={{ alignItems: "center", minWidth: 92 }}>
        <T variant="headline">{clockLabel(time)}</T>
        <T variant="footnote" tone="muted">
          {time}
        </T>
      </View>
      <Stepper label="Hour later" disabled={readOnly} onPress={() => set((hour ?? 9) + 1, minute ?? 0)} text="+1h" />
      <Stepper label="15 minutes earlier" disabled={readOnly} onPress={() => set(hour ?? 9, (minute ?? 0) - 15)} text="−15m" />
      <Stepper label="15 minutes later" disabled={readOnly} onPress={() => set(hour ?? 9, (minute ?? 0) + 15)} text="+15m" />
    </View>
  );
}

function Stepper({
  label,
  text,
  disabled,
  onPress,
}: {
  label: string;
  text: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      disabled={disabled}
      feedback="highlight"
      onPress={onPress}
      style={{
        minWidth: 48,
        minHeight: 40,
        paddingHorizontal: space.sm,
        borderRadius: radius.sm,
        backgroundColor: colors.raised,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <T variant="subhead" tone="secondary">
        {text}
      </T>
    </Tap>
  );
}

function TimingFields({
  timing,
  readOnly,
  onTiming,
}: {
  timing: ScheduleTiming;
  readOnly: boolean;
  onTiming: (timing: ScheduleTiming) => void;
}) {
  const { colors } = useTheme();
  switch (timing.kind) {
    case "daily":
    case "weekly": {
      const days = daysOf(timing);
      return (
        <View style={{ gap: space.md }}>
          <TimeField time={timing.time} readOnly={readOnly} onTime={(time) => onTiming({ ...timing, time })} />
          <View style={{ flexDirection: "row", gap: space.xs }}>
            {DAY_LETTERS.map((letter, day) => {
              const on = days.includes(day);
              return (
                <Tap
                  key={day}
                  label={DAY_NAMES[day]!}
                  selected={on}
                  disabled={readOnly}
                  feedback="highlight"
                  onPress={() => {
                    haptics.select();
                    onTiming(toggleDay(timing, day));
                  }}
                  style={{
                    flex: 1,
                    minHeight: 44,
                    borderRadius: radius.full,
                    backgroundColor: on ? colors.prominent : colors.raised,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <T variant="subhead" tone={on ? "onProminent" : "secondary"} style={on ? { fontWeight: "600" } : undefined}>
                    {letter}
                  </T>
                </Tap>
              );
            })}
          </View>
          {days.length === 1 ? (
            <T variant="footnote" tone="muted">
              At least one day stays picked.
            </T>
          ) : null}
        </View>
      );
    }
    case "every_hours":
      return (
        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Stepper
              label="One hour less between runs"
              text="−"
              disabled={readOnly || timing.hours <= 1}
              onPress={() => onTiming({ ...timing, hours: Math.max(1, timing.hours - 1) })}
            />
            <T variant="headline" style={{ minWidth: 120, textAlign: "center" }}>
              {timing.hours === 1 ? "Every hour" : `Every ${timing.hours} hours`}
            </T>
            <Stepper
              label="One hour more between runs"
              text="+"
              disabled={readOnly || timing.hours >= 168}
              onPress={() => onTiming({ ...timing, hours: Math.min(168, timing.hours + 1) })}
            />
          </View>
          <NumberField
            label="Hours between runs"
            hideLabel
            value={timing.hours}
            min={1}
            max={168}
            readOnly={readOnly}
            onValue={(hours) => onTiming({ ...timing, hours })}
          />
        </View>
      );
    case "after_finish":
      return (
        <View style={{ gap: space.sm }}>
          <T variant="subhead" tone="secondary">
            Count from when the previous run finishes, so a long run pushes the next one out.
          </T>
          <NumberField
            label="Minutes after it finishes"
            value={timing.minutes}
            min={1}
            max={10_080}
            readOnly={readOnly}
            onValue={(minutes) => onTiming({ kind: "after_finish", minutes })}
          />
        </View>
      );
    case "once": {
      const parts = onceParts(timing.at);
      return (
        <View style={{ gap: space.md }}>
          <DateField
            date={parts.date}
            readOnly={readOnly}
            onDate={(date) => {
              const at = onceFromParts(date, parts.time);
              if (at) onTiming({ kind: "once", at });
            }}
          />
          <TimeField
            time={parts.time}
            readOnly={readOnly}
            onTime={(time) => {
              const at = onceFromParts(parts.date, time);
              if (at) onTiming({ kind: "once", at });
            }}
          />
          <T variant="footnote" tone="muted">
            A past date stays shown here; the preview names it instead of moving it for you.
          </T>
        </View>
      );
    }
    case "cron":
      return (
        <Field
          label="Cron line"
          placeholder="30 9 * * 1-5"
          value={timing.expr}
          editable={!readOnly}
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={(expr) => onTiming({ kind: "cron", expr })}
        />
      );
  }
}

/** A number the person can clear and retype; only in-range values reach the draft. */
function NumberField({
  label,
  hideLabel,
  value,
  min,
  max,
  readOnly,
  onValue,
}: {
  label: string;
  hideLabel?: boolean;
  value: number;
  min: number;
  max: number;
  readOnly: boolean;
  onValue: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => {
    if (Number(text) !== value) setText(String(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <Field
      label={label}
      hideLabel={hideLabel}
      value={text}
      editable={!readOnly}
      keyboardType="number-pad"
      onChangeText={(next) => {
        setText(next);
        const parsed = Number(next.replace(/[^0-9]/g, ""));
        if (Number.isInteger(parsed) && parsed >= min && parsed <= max) onValue(parsed);
      }}
      onBlur={() => setText(String(value))}
    />
  );
}

/** The Once date as typed text, past dates included; only a real date reaches the draft. */
function DateField({
  date,
  readOnly,
  onDate,
}: {
  date: string;
  readOnly: boolean;
  onDate: (date: string) => void;
}) {
  const [text, setText] = useState(date);
  useEffect(() => {
    if (text.trim() !== date) setText(date);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);
  return (
    <Field
      label="Date (YYYY-MM-DD)"
      value={text}
      editable={!readOnly}
      autoCapitalize="none"
      autoCorrect={false}
      error={text.trim() && !onceFromParts(text.trim(), "09:00") ? "Use a real date, like 2026-12-25." : undefined}
      onChangeText={(next) => {
        setText(next);
        if (onceFromParts(next.trim(), "09:00")) onDate(next.trim());
      }}
      onBlur={() => setText(date)}
    />
  );
}

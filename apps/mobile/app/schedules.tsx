import { PullRefresh, usePullOffset } from "../src/ui/PullRefresh";
import { useDockInset } from "../src/ui/useDockInset";
// Schedules: every machine's schedules, grouped by the machine that keeps them, with a project filter. A tap opens the
// editor (create, edit, approve, move, delete); a row also offers Pause or Resume, Run now and its last run's thread.
// Each action goes to the machine that keeps the schedule, which checks the phone's access as it does the desktop's. A
// machine that is away shows its last known list, and its editor is read-only until it is back. With none yet, the
// starter templates (#301) stand in for the empty state: each opens the editor prefilled but unsaved, and the
// header + stays the one blank start, so no second New button repeats it.
import { router, Stack, useFocusEffect } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { Alert } from "../src/ui/Alert";
import { FlatList, View } from "react-native";
import { problemFor, useMachineView } from "../src/state/runtime";
import { isOutcomeUnknown } from "../src/state/protocol";
import { loadSchedules, runScheduleNow, scheduleMachines, setScheduleEnabled, useScheduleList, watchSchedules } from "../src/state/schedules";
import { SCHEDULE_TEMPLATES } from "../../../packages/koko-client/src/scheduleTemplates";
import { groupByMachine, scheduleRow, timingShort, waitingProposal, type ListedSchedule, type ScheduleRowModel } from "../src/state/schedulesModel";
import { HeaderActions } from "../src/ui/ActionMenu";
import { InsetGroup, ListRow, SectionFooter, SectionHeader, type SwipeAction } from "../src/ui/List";
import type { MenuItem } from "../src/ui/menuModel";
import { Button, Empty, ErrorBanner, Icon } from "../src/ui/primitives";
import { StatusGlyph } from "../src/ui/TaskGlyphs";
import { showToast } from "../src/ui/Toast";
import { space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";

const PHONE_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
})();

/** The phone's symbols for the shared starter templates (#301), by template id. */
const TEMPLATE_ICONS: Record<string, "clock.arrow.circlepath" | "arrow.triangle.pull" | "arrow.clockwise"> = {
  "nightly-test-self-healing": "clock.arrow.circlepath",
  "pr-gatekeeper": "arrow.triangle.pull",
  "dependency-watch": "arrow.clockwise",
};

type Row =
  | { kind: "header"; key: string; title: string; count: number; offline: boolean; first: boolean }
  | { kind: "schedule"; key: string; schedule: ListedSchedule; keeper: string; project?: string; last: boolean };

const openThread = (id: string) => router.push({ pathname: "/thread/[id]", params: { id } });

async function act(what: string, work: () => Promise<unknown>) {
  try {
    await work();
  } catch (e) {
    const problem = problemFor(e, what);
    Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
  }
}

function pause(schedule: ListedSchedule, enabled: boolean) {
  void act(enabled ? "resume the schedule" : "pause the schedule", async () => {
    await setScheduleEnabled(schedule, enabled);
    showToast(enabled ? `${schedule.name} resumed` : `${schedule.name} paused`);
  });
}

function runNow(schedule: ListedSchedule) {
  void (async () => {
    try {
      const run = await runScheduleNow(schedule);
      const threadId = run.thread_id;
      if (run.outcome === "starting") showToast(`${schedule.name} starting`);
      else if (run.outcome === "started" && threadId) showToast(`${schedule.name} started`, { title: "Open", onPress: () => openThread(threadId) });
      else showToast(run.reason ?? "The run didn’t start");
    } catch (e) {
      // Sent and unanswered (#497): it may already be running on the keeper, whose list is
      // refreshing. Never a plain failure, and no re-run offered as if nothing happened.
      if (isOutcomeUnknown(e)) {
        showToast(`${schedule.name}: outcome unknown. It may already be running; check the list before running it again.`);
        return;
      }
      const problem = problemFor(e, "run the schedule");
      Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
    }
  })();
}

/** The actions a row offers, or the one line that says why it can't be changed now. */
const openEditor = (schedule: ListedSchedule) =>
  router.push({ pathname: "/schedule-edit", params: { id: schedule.id, holder: schedule.holder } });

function actions(schedule: ListedSchedule, row: ScheduleRowModel): MenuItem[] {
  const items: MenuItem[] = [
    {
      // A waiting proposal opens its review card even from the last known copy (#770),
      // so the menu names that, not a plain view or edit.
      title: waitingProposal(schedule) ? "Review proposal" : schedule.unavailable ? "View" : "Edit",
      icon: waitingProposal(schedule) ? "calendar" : "pencil",
      onPress: () => openEditor(schedule),
    },
  ];
  if (row.blocked) items.push({ title: "Can’t change it now", subtitle: row.blocked, icon: "exclamationmark.circle", disabled: true });
  if (row.canRun) items.push({ title: "Run now", icon: "play.fill", onPress: () => runNow(schedule) });
  if (row.canPause) items.push({ title: "Pause", icon: "pause.circle", onPress: () => pause(schedule, false) });
  if (row.canResume) items.push({ title: "Resume", icon: "play.circle", onPress: () => pause(schedule, true) });
  const lastThread = schedule.last_run?.thread_id;
  if (lastThread) items.push({ title: "Open last run", icon: "text.bubble", onPress: () => openThread(lastThread) });
  return items;
}

function ScheduleRow({ schedule, keeper, project, last }: { schedule: ListedSchedule; keeper: string; project?: string; last: boolean }) {
  const { colors } = useTheme();
  const row = scheduleRow(schedule, keeper, PHONE_ZONE);
  const menu = actions(schedule, row);
  const quiet = schedule.unavailable || !schedule.enabled;
  const swipe: SwipeAction[] = [];
  if (row.canPause) swipe.push({ title: "Pause", icon: "pause.circle", tone: "neutral", onPress: () => pause(schedule, false) });
  if (row.canResume) swipe.push({ title: "Resume", icon: "play.circle", tone: "accent", onPress: () => pause(schedule, true) });
  const subtitle = [row.line.text, project].filter(Boolean).join(" · ");
  return (
    <ListRow
      title={schedule.name}
      meta={row.unseenFailed ? `${row.unseenFailed} unseen` : undefined}
      subtitle={subtitle}
      subtitleLines={2}
      preview={row.detail || undefined}
      leading={
        row.line.tone === "danger" ? (
          <StatusGlyph phase="failed" size={20} />
        ) : (
          <Icon name="calendar" size={20} color={quiet ? colors.muted : colors.secondary} />
        )
      }
      dimmed={schedule.unavailable}
      label={[schedule.name, subtitle, row.detail, row.unseenFailed ? `${row.unseenFailed} unseen failed ${row.unseenFailed === 1 ? "run" : "runs"}` : ""].filter(Boolean).join(", ")}
      onPress={() => openEditor(schedule)}
      menu={menu}
      menuTitle={schedule.name}
      swipe={swipe.length ? { trailing: swipe } : undefined}
      separator={!last}
    />
  );
}

export default function SchedulesScreen() {
  const dockInset = useDockInset();
  const { colors } = useTheme();
  const view = useMachineView();
  const list = useScheduleList();
  const scroll = usePullOffset();
  const [refreshing, setRefreshing] = useState(false);
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const machines = useMemo(() => scheduleMachines(), [view]);
  const reachable = machines.map((m) => `${m.machineId}:${m.offline ? 0 : 1}`).join();

  useFocusEffect(
    useCallback(() => {
      void loadSchedules(machines);
      // Live changes from each keeping machine update rows in place while the list is open.
      const unwatch = watchSchedules(machines);
      // Read again when a machine comes or goes, not on every change of the view.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      return unwatch;
    }, [reachable]),
  );

  // A schedule's project is the keeping machine's own copy: the same repository on every machine is one project.
  const projects = useMemo(() => {
    const byCopy = new Map<string, { key: string; name: string }>();
    for (const logical of view.projects)
      for (const instance of logical.instances) byCopy.set(`${instance.machineId}/${instance.project.id}`, { key: logical.key, name: logical.primary.project.name });
    return byCopy;
  }, [view.projects]);
  const projectOf = (s: ListedSchedule) => projects.get(`${s.holder}/${s.project_id}`);
  const filterChoices = useMemo(() => {
    const seen = new Map<string, string>();
    for (const s of list.schedules) {
      const p = projects.get(`${s.holder}/${s.project_id}`);
      if (p) seen.set(p.key, p.name);
    }
    return [...seen].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [list.schedules, projects]);

  const rows = useMemo(() => {
    const shown = projectKey ? list.schedules.filter((s) => projectOf(s)?.key === projectKey) : list.schedules;
    const out: Row[] = [];
    const groups = groupByMachine(shown, machines);
    groups.forEach((group, g) => {
      if (machines.length > 1)
        out.push({ kind: "header", key: `h:${group.machine.machineId}`, title: group.machine.name, count: group.schedules.length, offline: group.offline, first: g === 0 });
      group.schedules.forEach((schedule, i) =>
        out.push({
          kind: "schedule",
          key: `${schedule.holder}/${schedule.id}`,
          schedule,
          keeper: group.machine.name,
          ...(projectKey ? {} : { project: projectOf(schedule)?.name }),
          last: i === group.schedules.length - 1,
        }),
      );
    });
    return out;
    // `projectOf` reads `projects`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.schedules, machines, projectKey, projects]);

  const errors = Object.values(list.errors);
  const chosen = filterChoices.find((p) => p.key === projectKey);
  return (
    <View style={{ flex: 1, backgroundColor: colors.page }}>
      <Stack.Screen options={{ title: chosen?.name ?? "Schedules", headerLargeTitleEnabled: true }} />
      <HeaderActions
        buttons={[
          {
            icon: "calendar.badge.plus",
            label: "New schedule",
            onPress: () => router.push("/schedule-edit"),
          },
        ]}
        menu={
          filterChoices.length > 1
            ? {
                label: "Filter by project",
                title: "Show schedules from",
                items: [
                  { title: "All projects", checked: !projectKey, onPress: () => setProjectKey(null) },
                  ...filterChoices.map((p) => ({
                    title: p.name,
                    checked: projectKey === p.key,
                    onPress: () => setProjectKey(p.key),
                  })),
                ],
              }
            : undefined
        }
      />
      <PullRefresh offset={scroll.offset} refreshing={refreshing} label="Refreshing schedules"
        onRefresh={() => {
          setRefreshing(true);
          void loadSchedules(scheduleMachines()).finally(() => setRefreshing(false));
        }}
      >
        <FlatList
          onScroll={scroll.onScroll}
          scrollEventThrottle={16}
          contentInsetAdjustmentBehavior="automatic"
          style={{ flex: 1, backgroundColor: colors.page }}
          contentContainerStyle={{ flexGrow: 1, paddingBottom: dockInset || space["3xl"] }}
          data={rows}
          keyExtractor={(row) => row.key}
          ListHeaderComponent={
            errors.length ? (
              <View style={{ gap: space.md, paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.sm }}>
                {errors.slice(0, 3).map((problem, index) => (
                  <ErrorBanner key={index} error={problem} onRetry={() => void loadSchedules(machines)} />
                ))}
              </View>
            ) : null
          }
          ListEmptyComponent={
            !list.loaded ? (
              <Working label="Loading schedules" />
            ) : list.schedules.length === 0 ? (
              <View style={{ paddingHorizontal: space.lg }}>
                <SectionHeader title="Start from an example" first />
                <InsetGroup>
                  {SCHEDULE_TEMPLATES.map((template) => (
                    <ListRow
                      key={template.id}
                      title={template.name}
                      subtitle={`${template.blurb} · ${timingShort(template.timing)}`}
                      subtitleLines={2}
                      leading={<Icon name={TEMPLATE_ICONS[template.id] ?? "calendar"} size={20} color={colors.secondary} />}
                      chevron
                      label={`${template.name}, ${template.blurb}, ${timingShort(template.timing)}`}
                      onPress={() => router.push({ pathname: "/schedule-edit", params: { template: template.id } })}
                    />
                  ))}
                </InsetGroup>
                <SectionFooter inset>
                  {"An example opens filled in but unsaved; nothing is created until you save it. Tap + for a blank schedule."}
                </SectionFooter>
              </View>
            ) : (
              <Empty
                icon="calendar"
                title="No schedules"
                detail="No schedule in this project yet."
                action={<Button onPress={() => router.push("/schedule-edit")}>New schedule</Button>}
              />
            )
          }
          renderItem={({ item: row }) =>
            row.kind === "header" ? (
              <View style={{ paddingHorizontal: space.lg }}>
                <SectionHeader title={row.offline ? `${row.title} · Offline` : row.title} count={row.count} first={row.first} />
              </View>
            ) : (
              <ScheduleRow schedule={row.schedule} keeper={row.keeper} project={row.project} last={row.last} />
            )
          }
        />
      </PullRefresh>
    </View>
  );
}

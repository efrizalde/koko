import {
  createTurnGrouper,
  rewoundTurnIds,
  type Block,
  type TurnGroup,
} from "../../../../packages/koko-client/src/transcript.ts";
import { runSummary } from "../../../../packages/koko-client/src/workRun.ts";
import { signInRows } from "../../../../packages/koko-client/src/signIn.ts";
import { toolLine } from "../../../../packages/koko-client/src/toolActivity.ts";
import { orchestrationTool } from "../../../../packages/koko-client/src/orchestrationTools.ts";
import type { LoginRecipe } from "../../../../packages/koko-client/src/loginRecipes.ts";
import { visualAnswerInput } from "../../../../packages/koko-client/src/visualAnswer.ts";
import { plural } from "./format.ts";
import { hasReceipts, memoryReceipts, type MemoryReceipts } from "./palsModel.ts";
import {
  densityBlockVisible,
  densityTaskFailed,
  type TranscriptDensity,
} from "./transcriptDensityModel.ts";
import type { TranscriptOpeningGap } from "../../../../packages/koko-client/src/types.ts";

type RuntimeTaskBlock = Extract<Block, { kind: "runtime_task" }>;

/**
 * The turn Regenerate may re-ask (#252): the latest user turn that settled
 * without an error and was not rewound away. Null while a turn runs or the
 * thread has no settled reply yet.
 */
export function regenerableTurnId(blocks: Block[]): string | null {
  const rewound = rewoundTurnIds(blocks);
  let lastUser: string | null = null;
  const settledOk = new Set<string>();
  for (const block of blocks) {
    if (block.kind === "user") lastUser = block.turnId;
    if (block.kind === "turn_end" && !block.error) settledOk.add(block.turnId);
  }
  if (!lastUser || rewound.has(lastUser) || !settledOk.has(lastUser)) return null;
  return lastUser;
}

export type TurnRow =
  | {
      kind: "block";
      key: string;
      block: Block;
      /** Inside an open step group: drawn as a compact work row. */
      nested: boolean;
      thinking: boolean;
      /** The command's output says its CLI is signed out: the row offers to sign in. */
      signIn?: LoginRecipe;
      /** First row of a turn (the user's message, or whatever opens a paginated turn). */
      first?: boolean;
    }
  | {
      kind: "work";
      key: string;
      /** The key `expandedTurns` toggles. */
      turnId: string;
      /** "12 steps · 3m 43s" for a finished turn, the run's summary while it runs. */
      label: string;
      /** "1 failed", shown apart from the label. */
      failed: string | null;
      /** "1 result unknown", shown apart from the label. */
      unknown: string | null;
      expanded: boolean;
    }
  | {
      /** A finished turn that changed files: "Edited 3 files" with Undo on the newest turn. */
      kind: "files";
      key: string;
      threadId: string;
      turnId: string;
    }
  | {
      /** Two or more agents launched in one turn (subagents, delegated agents), as one disclosure. */
      kind: "agents";
      key: string;
      /** The key `expandedTurns` toggles. */
      turnId: string;
      threadId: string;
      launches: Block[];
      expanded: boolean;
    }
  | {
      /** The skipped middle of a turn too long for the opening page (#532). */
      kind: "gap";
      key: string;
      turnId: string;
      skippedRows: number;
    }
  | {
      kind: "processes";
      key: string;
      threadId: string;
      /** Shell and monitor tasks still running; never agents (they keep their own rows). */
      tasks: RuntimeTaskBlock["task"][];
    }
  | {
      /** A Pal's "Remembered" and "Read N memories" lines under its reply (#248), from the turn's memory calls. */
      kind: "memory";
      key: string;
      threadId: string;
      receipts: MemoryReceipts;
    };

export function workDuration(milliseconds: number) {
  // An unreadable duration (a damaged completed time, say) reads as absent,
  // never as "NaNh NaNm" in a row's meta line.
  if (!Number.isFinite(milliseconds)) return "";
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const ACTIVE_TASK = ["pending", "running", "waiting", "stopping"];
const activeTask = (block: Block): block is RuntimeTaskBlock =>
  block.kind === "runtime_task" && ACTIVE_TASK.includes(block.task.status);

/** A process or monitor still running: it folds into the one "N processes running" row. */
export const runningProcess = (block: Block): block is RuntimeTaskBlock =>
  activeTask(block) && block.task.kind !== "agent";

function launchesAgent(block: Extract<Block, { kind: "tool" }>) {
  const leaf = block.call.name.split(/__|[/:.]/).at(-1)!.toLowerCase().replace(/[^a-z]/g, "");
  return ["task", "agent", "subagent", "delegate", "spawnagent"].includes(leaf);
}

/** Delegations and messages to other threads keep their own rows ("Delegated …", "Sent to …"). */
export const orchestrationRow = (block: Block) => {
  if (block.kind !== "tool") return false;
  const tool = orchestrationTool(block.call.name);
  return tool === "agent_delegate" || tool === "thread_send";
};

/** An agent started in this turn: a provider subagent task, or a delegated child. */
export const agentLaunch = (block: Block) =>
  (block.kind === "runtime_task" && block.task.kind === "agent") ||
  (block.kind === "tool" && orchestrationTool(block.call.name) === "agent_delegate");

/** Settled work that folds into the step group. Agents, unanswered requests, errors and live output stay in the transcript. */
function folds(block: Block) {
  switch (block.kind) {
    case "tool":
      return block.complete && !block.isError && !launchesAgent(block) && !orchestrationRow(block);
    case "runtime_task":
      return block.task.kind !== "agent" && !activeTask(block);
    case "assistant":
      return block.complete;
    case "approval":
      return !!block.decision;
    case "notice":
      return block.level !== "error";
    default:
      // The user's steered messages, images and visuals always stay in the transcript.
      return false;
  }
}

/** A finished call that wrote files: its turn gets the edited-files card. */
const edits = (block: Block) =>
  block.kind === "tool" && block.complete && !block.isError && ["edit", "write"].includes(toolLine(block.call).kind);

/** "12 steps · 3m 43s": tool calls and processes count as steps; reasoning alone reads "Worked for 12s". */
function settledLabel(work: readonly Block[], durationMs: number) {
  const steps = work.filter((block) => block.kind === "tool" || block.kind === "runtime_task").length;
  const duration = workDuration(durationMs);
  const counted = plural(steps, { one: "1 step", other: `${steps} steps` });
  if (!duration) return steps ? counted : "Worked";
  return steps ? `${counted} · ${duration}` : `Worked for ${duration}`;
}

/** Flatten work into the existing virtual list, never a giant nested scroll view. */
export function createTurnRows(threadId: string) {
  const groupTurns = createTurnGrouper();
  let cache = new Map<
    string,
    { group: TurnGroup; expanded: ReadonlySet<string>; density: TranscriptDensity; gap: string; rows: TurnRow[] }
  >();
  let lastExpanded = new Set<string>();
  // Expansion keys of one turn: its own id and its running groups' keys.
  const turnKeys = (turnId: string, all: ReadonlySet<string>) =>
    new Set([...all].filter((key) => key === turnId || key.startsWith(`${turnId}:`)));
  const sameKeys = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
    a.size === b.size && [...a].every((key) => b.has(key));
  return (
    blocks: Block[],
    expandedTurns: ReadonlySet<string>,
    density: TranscriptDensity = "all",
    openingGap?: TranscriptOpeningGap | null,
  ): TurnRow[] => {
    const next = new Map<
      string,
      { group: TurnGroup; expanded: ReadonlySet<string>; density: TranscriptDensity; gap: string; rows: TurnRow[] }
    >();
    const result: TurnRow[] = [];
    const groups = groupTurns(blocks);
    // A text delta rarely changes disclosure. Compare one snapshot per update
    // instead of filtering the same keys for every settled turn.
    const unchanged = sameKeys(lastExpanded, expandedTurns);
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const grouped = groups[groupIndex]!;
      const previous = cache.get(grouped.key);
      const expanded = unchanged && previous ? previous.expanded : turnKeys(grouped.key, expandedTurns);
      const gapKey = openingGap && openingGap.turn_id === grouped.turnId ? `${openingGap.after_seq}:${openingGap.before_seq}:${openingGap.skipped_rows}` : "";
      if (
        grouped.end &&
        previous?.group === grouped &&
        previous.density === density &&
        previous.gap === gapKey &&
        (unchanged || sameKeys(previous.expanded, expanded))
      ) {
        next.set(grouped.key, previous);
        result.push(...previous.rows);
        continue;
      }
      // Koko's compaction of an idle thread is one row: no message, work or footer of its own.
      const idle = grouped.work.find((block) => block.kind === "idle_compaction");
      if (idle) {
        const rows: TurnRow[] = [{ kind: "block", key: `${grouped.key}:${idle.kind}:${idle.id}`, block: idle, nested: false, thinking: false }];
        next.set(grouped.key, { group: grouped, expanded, density, gap: gapKey, rows });
        result.push(...rows);
        continue;
      }
      // A context refresh follows its turn, so it closes the turn's rows instead of folding into its work.
      const rotations = grouped.work.filter((block) => block.kind === "rotation");
      const group = rotations.length ? { ...grouped, work: grouped.work.filter((block) => block.kind !== "rotation") } : grouped;
      const rows: TurnRow[] = [];
      const chips = signInRows(group.work);
      // Transcript density (#38): quiet modes drop routine tool activity from
      // the projection only; the blocks themselves are untouched. Delegations
      // and messages to other threads keep their rows in every mode, and the
      // prompt, final reply, edited-files card and footer below never pass
      // through the filter.
      const visibleWork =
        density === "all"
          ? group.work
          : group.work.filter(
              (block) =>
                agentLaunch(block) ||
                orchestrationRow(block) ||
                densityBlockVisible(block, density, group.liveThinkingId),
            );
      // A visual that asks is answered under the visual itself, not by a separate card.
      const underVisual = (block: Block) => {
        const asks = block.kind === "approval" && !block.decision ? visualAnswerInput(block.approval) : null;
        return !!asks && !!group.visuals?.some((visual) => visual.id === asks.visual_id);
      };
      // A segment with neither text nor reasoning draws nothing; it must not leave an empty row.
      const empty = (block: Block) => block.kind === "assistant" && !block.text.trim() && !block.thinking.trim();
      const add = (block: Block, nested = false) =>
        !underVisual(block) &&
        !empty(block) &&
        rows.push({
          kind: "block",
          key: `${group.key}:${block.kind}:${block.id}`,
          block,
          nested,
          thinking: block.id === group.liveThinkingId,
          ...(block.kind === "tool" && chips.has(block.call.id) ? { signIn: chips.get(block.call.id) } : {}),
          ...(rows.length === 0 ? { first: true } : {}),
        });
      // A foreground command's still-running tool call is its one row; its process
      // task joins this group only once that call settles and the process runs on.
      const runningCalls = new Set(
        visibleWork.flatMap((block) => (block.kind === "tool" && !block.complete ? [block.call.id] : [])),
      );
      const processes = visibleWork
        .filter(runningProcess)
        .filter((block) => !block.task.tool_call_id || !runningCalls.has(block.task.tool_call_id));
      const addProcesses = () => {
        if (processes.length)
          rows.push({ kind: "processes", key: `${group.key}:processes`, threadId, tasks: processes.map((block) => block.task) });
      };
      // A launch tool whose agent task is in the turn: the task's row stands for it.
      const taskCalls = new Set(
        visibleWork.flatMap((block) =>
          block.kind === "runtime_task" && block.task.kind === "agent" && block.task.tool_call_id ? [block.task.tool_call_id] : [],
        ),
      );
      const shadowed = (block: Block) => block.kind === "tool" && taskCalls.has(block.call.id);
      const launches = visibleWork.filter(agentLaunch);
      let groupShown = false;
      /** The agents group goes where the first launch was; later launches join it. */
      const addLaunch = (block: Block) => {
        if (launches.length < 2) return add(block);
        if (groupShown) return;
        groupShown = true;
        const key = `${group.key}:agents`;
        const open = expandedTurns.has(key);
        rows.push({ kind: "agents", key, turnId: key, threadId, launches, expanded: open });
        if (open) launches.forEach((launch) => add(launch, true));
      };
      if (group.user) add(group.user);
      if (gapKey && openingGap)
        rows.push({ kind: "gap", key: `${group.key}:gap`, turnId: group.turnId, skippedRows: openingGap.skipped_rows });
      // A paginated running turn may not have its user message loaded yet.
      // Settled steps fold into groups in place; narration and unfinished work stay visible.
      if (!group.end) {
        let run: Block[] = [];
        const flush = () => {
          const steps = run.filter((block) => block.kind !== "assistant");
          if (steps.length < 2) run.forEach((block) => add(block));
          else {
            const key = `${group.key}:run:${run[0]!.id}`;
            const open = expandedTurns.has(key);
            const summary = runSummary(run);
            rows.push({ kind: "work", key, turnId: key, label: summary.label, failed: summary.failed, unknown: summary.unknown, expanded: open });
            if (open) run.forEach((block) => add(block, true));
          }
          run = [];
        };
        const work = [...visibleWork, ...group.images, ...(group.visuals ?? []), ...(group.pages ?? [])].sort((a, b) => a.seq - b.seq);
        for (const block of work) {
          if (runningProcess(block) || shadowed(block)) continue;
          if (agentLaunch(block)) {
            flush();
            addLaunch(block);
            continue;
          }
          // Narration is a step boundary: it stays readable, so it is never folded. Settled reasoning
          // without text is part of the run (the summary says "Thought"); live reasoning stays visible.
          const reasoningOnly = block.kind === "assistant" && !block.text.trim() && block.id !== group.liveThinkingId;
          if (((folds(block) && block.kind !== "assistant") || reasoningOnly) && !(density !== "all" && densityTaskFailed(block))) run.push(block);
          else {
            flush();
            add(block);
          }
        }
        flush();
        addProcesses();
        if (group.consultations?.length)
          [...group.consultations].sort((a, b) => a.seq - b.seq).forEach((block) => add(block));
      } else {
        const folded = (block: Block) =>
          folds(block) &&
          !(block.kind === "notice" && !group.answer) &&
          // A failed task appears with its error in quiet modes instead of
          // waiting behind the work summary.
          !(density !== "all" && densityTaskFailed(block));
        const work = visibleWork.filter((block) => folded(block) && !runningProcess(block));
        visibleWork
          .filter((block) => !folded(block) && !runningProcess(block) && !shadowed(block))
          .forEach((block) => (agentLaunch(block) ? addLaunch(block) : add(block)));
        if (work.length) {
          const summary = runSummary(work);
          rows.push({
            kind: "work",
            key: `${group.key}:work`,
            turnId: group.key,
            label: settledLabel(work, group.end.durationMs),
            failed: summary.failed,
            unknown: summary.unknown,
            expanded: expandedTurns.has(group.key),
          });
          if (expandedTurns.has(group.key)) work.forEach((block) => add(block, true));
        }
        addProcesses();
        group.visuals?.forEach((block) => add(block));
        // Pages a command asked to open stay in view: they wait for Open or Dismiss.
        group.pages?.forEach((block) => add(block));
        group.images.forEach((block) => add(block));
        if (group.answer) add(group.answer);
        if (group.consultations?.length)
          [...group.consultations].sort((a, b) => a.seq - b.seq).forEach((block) => add(block));
        const receipts = memoryReceipts(group.work);
        if (hasReceipts(receipts)) rows.push({ kind: "memory", key: `${group.key}:memory`, threadId, receipts });
        // The edited-files card acts on the whole turn: once, under its last segment.
        if (groups[groupIndex + 1]?.turnId !== group.turnId && groups.some((segment) => segment.turnId === group.turnId && segment.work.some(edits)))
          rows.push({ kind: "files", key: `${group.key}:files`, threadId, turnId: group.turnId });
        add(group.end);
      }
      if (group.reverted) add(group.reverted);
      // Group worktree threads: repositories changed outside the worktree, after the turn's answer.
      group.outside?.forEach((block) => add(block));
      // Edits outside the thread's folder: the card above cannot show them.
      group.outsideEdits?.forEach((block) => add(block));
      // Pull requests this turn created or pushed to (#297 §6).
      group.pulls?.forEach((block) => add(block));
      rotations.forEach((block) => add(block));
      // `/clear` ("New session") and model/effort changes: lines between this turn and the next.
      group.markers?.forEach((block) => add(block));
      next.set(group.key, { group: grouped, expanded, density, gap: gapKey, rows });
      result.push(...rows);
    }
    if (!unchanged) lastExpanded = new Set(expandedTurns);
    cache = next;
    return result;
  };
}

// The checklist an agent keeps for its own work, read from its tool calls. Harnesses report it in two ways: a call that
// carries the whole list (`TodoWrite`, Codex's `update_plan`, an ACP plan), or one call per item (Claude Code's `TaskCreate`
// and `TaskUpdate`). Both read as the same steps here, so every client shows one checklist.
import type { Block } from "./transcript.ts";

export type PlanStatus = "pending" | "running" | "done";

export interface PlanStep {
  id: string;
  text: string;
  /** How the step reads while it is worked on ("Running the tests"), when the agent gave one. */
  active?: string;
  status: PlanStatus;
  durationMs?: number;
}

export interface Plan {
  steps: PlanStep[];
  /** The turn that last changed the plan. */
  turnId: string;
}

type ToolBlock = Extract<Block, { kind: "tool" }>;
type PlanTool = "list" | "create" | "update";

const PLAN_TOOL: Record<string, PlanTool> = {
  updateplan: "list",
  plan: "list",
  todo: "list",
  todowrite: "list",
  taskcreate: "create",
  taskupdate: "update",
};
const tools = new Map<string, PlanTool | null>();
/** Exact names only: Koko's own `koko_task_create` files a board task, not a step of the plan. */
function planTool(name: string): PlanTool | null {
  let tool = tools.get(name);
  if (tool === undefined) {
    tool = PLAN_TOOL[name.toLowerCase().replace(/[_-]/g, "")] ?? null;
    tools.set(name, tool);
  }
  return tool;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const words = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

function planStatus(value: unknown): PlanStatus {
  const status = String(value).toLowerCase().replace(/[_-]/g, "");
  return status === "inprogress" || status === "running" ? "running" : status === "completed" || status === "done" ? "done" : "pending";
}

function listSteps(input: Record<string, unknown> | null): PlanStep[] | null {
  const items = input?.plan ?? input?.todos ?? input?.entries;
  if (!Array.isArray(items)) return null;
  return items.flatMap((item, index) => {
    const fields = record(item);
    const text = words(fields?.step) ?? words(fields?.content) ?? words(fields?.text);
    if (!fields || !text) return [];
    return [{
      id: String(index + 1),
      text,
      active: words(fields.activeForm),
      status: planStatus(fields.status),
      ...(typeof fields.durationMs === "number" ? { durationMs: fields.durationMs } : {}),
    }];
  });
}

/** The id Claude Code gave a created task: in the structured result, or in "Task #3 created successfully". */
function createdId(output: unknown): string | undefined {
  const result = record(output);
  const id = record(record(result?.structured)?.task)?.id;
  if (typeof id === "string" || typeof id === "number") return String(id);
  const content = result?.content ?? output;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => words(record(part)?.text) ?? "").join(" ") : "";
  return /\bTask #(\d+)/.exec(text)?.[1];
}

function foldPlan(calls: readonly ToolBlock[]): Plan | null {
  let steps: PlanStep[] = [];
  let turnId = "";
  let nextId = 1;
  for (const block of calls) {
    const input = record(block.call.input);
    const tool = planTool(block.call.name);
    if (tool === "list") {
      const listed = listSteps(input);
      if (!listed) continue;
      steps = listed;
    } else if (tool === "create") {
      const text = words(input?.subject);
      if (!text) continue;
      // Until the call answers, the task takes the next number, as Claude Code itself counts.
      const id = createdId(block.output) ?? String(nextId);
      nextId = Math.max(nextId, Number(id) + 1 || nextId);
      // A finished list makes way for the next piece of work, and a repeated number means a new session started its own list.
      if ((turnId !== block.turnId && steps.every((step) => step.status === "done")) || steps.some((step) => step.id === id)) steps = [];
      steps = [...steps, { id, text, active: words(input?.activeForm), status: "pending" }];
    } else {
      const id = String(input?.taskId ?? "");
      // An update to a task created before the loaded history has no words to show.
      if (!steps.some((step) => step.id === id)) continue;
      steps = input?.status === "deleted"
        ? steps.filter((step) => step.id !== id)
        : steps.map((step) => step.id !== id ? step : {
          ...step,
          text: words(input?.subject) ?? step.text,
          active: words(input?.activeForm) ?? step.active,
          status: input?.status === undefined ? step.status : planStatus(input.status),
        });
    }
    turnId = block.turnId;
  }
  return steps.length ? { steps, turnId } : null;
}

/**
 * Reads the plan from a transcript, for use as a store selector: it returns the same object until a plan call changes, so
 * streaming text beside the plan renders nothing. Only the agent's own calls count, not its subagents', and a cleared
 * session starts without a plan.
 */
export function planReader(): (blocks: readonly Block[]) => Plan | null {
  let seen: readonly Block[] | undefined;
  let calls: ToolBlock[] = [];
  let plan: Plan | null = null;
  return (blocks) => {
    if (blocks === seen) return plan;
    seen = blocks;
    let next: ToolBlock[] = [];
    for (const block of blocks) {
      if (block.kind === "session_cleared") next = [];
      else if (block.kind === "tool" && !block.isError && block.origin.kind === "root" && !block.call.parent_id && planTool(block.call.name)) next.push(block);
    }
    if (next.length === calls.length && next.every((block, index) => block === calls[index])) return plan;
    calls = next;
    return (plan = foldPlan(calls));
  };
}

export interface PlanProgress {
  done: number;
  total: number;
  /** What is being worked on, or what comes next. Null once every step is done. */
  current: PlanStep | null;
}

export function planProgress(steps: readonly PlanStep[]): PlanProgress {
  return {
    done: steps.filter((step) => step.status === "done").length,
    total: steps.length,
    current: steps.find((step) => step.status === "running") ?? steps.find((step) => step.status === "pending") ?? null,
  };
}

/** A step's words: what it is doing while it runs, otherwise what it is. */
export const planStepLabel = (step: PlanStep): string => (step.status === "running" ? step.active ?? step.text : step.text);

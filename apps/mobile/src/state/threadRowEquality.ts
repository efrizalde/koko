// What a thread row shows, as plain values. The list rebuilds its row context
// on every change, so comparing that context by identity re-rendered every
// mounted row when one thread changed. Comparing these fields instead lets a
// row whose shown content is unchanged skip rendering. The field list mirrors
// what ThreadListRowView reads from its props: the row itself, the variant,
// the search query, project naming, selection, the thread's machine, and
// whether the thread is working. State the row subscribes to itself (list
// state, preview inputs, settings, theme) still re-renders it directly.

export interface ThreadRowShown<Thread> {
  thread: Thread;
  depth: number;
  childCount: number;
  open: boolean;
  child: boolean;
  variant: "list" | "sidebar";
  query: string;
  showProject: boolean;
  selected: boolean;
  projectName: string;
  compareLabel: string;
  machineId: string;
  machineName: string;
  machineOffline: boolean;
  machineShowGlyph: boolean;
  /** Undefined while activity comes from the row's own subscription. */
  working: boolean | undefined;
}

export function threadRowShown<Thread>(input: {
  row: { thread: Thread; depth: number; childCount: number; open: boolean; child: boolean };
  variant: "list" | "sidebar";
  query?: string;
  showProject?: boolean;
  selected: boolean;
  projectName: string;
  compareLabel?: string;
  machine?: { machineId: string; name: string; offline: boolean; showGlyph: boolean };
  working: boolean | undefined;
}): ThreadRowShown<Thread> {
  return {
    thread: input.row.thread,
    depth: input.row.depth,
    childCount: input.row.childCount,
    open: input.row.open,
    child: input.row.child,
    variant: input.variant,
    query: input.query ?? "",
    showProject: !!input.showProject,
    selected: input.selected,
    projectName: input.projectName,
    compareLabel: input.compareLabel ?? "",
    machineId: input.machine?.machineId ?? "",
    machineName: input.machine?.name ?? "",
    machineOffline: !!input.machine?.offline,
    machineShowGlyph: !!input.machine?.showGlyph,
    working: input.working,
  };
}

export function sameThreadRowShown<Thread>(a: ThreadRowShown<Thread>, b: ThreadRowShown<Thread>): boolean {
  return (
    a.thread === b.thread &&
    a.depth === b.depth &&
    a.childCount === b.childCount &&
    a.open === b.open &&
    a.child === b.child &&
    a.variant === b.variant &&
    a.query === b.query &&
    a.showProject === b.showProject &&
    a.selected === b.selected &&
    a.projectName === b.projectName &&
    a.compareLabel === b.compareLabel &&
    a.machineId === b.machineId &&
    a.machineName === b.machineName &&
    a.machineOffline === b.machineOffline &&
    a.machineShowGlyph === b.machineShowGlyph &&
    a.working === b.working
  );
}

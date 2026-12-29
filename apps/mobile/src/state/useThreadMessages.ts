import { useEffect, useMemo, useState } from "react";
import type { ListsView } from "./machineLists";
import { useMachineFilter } from "./machineFilter";
import type { ThreadSearchHit } from "./protocol";
import { machineHub, rpc, threadMachine } from "./runtime";

type Hits = Map<string, ThreadSearchHit>;
const empty: Hits = new Map();

/** Keep local matches available while each online machine searches its own history. */
export function useThreadMessages(lists: ListsView, query: string, archived: boolean) {
  const selected = useMachineFilter();
  const term = query.trim();
  const scope = lists.machines.some((m) => m.machineId === selected) ? selected : null;
  const machines = lists.machines.length
    ? lists.machines.filter((m) => !m.offline && (!scope || scope === m.machineId)).map((m) => m.machineId)
    : [null];
  const key = JSON.stringify([term, archived, machines]);
  const [result, setResult] = useState<{ key: string; byMachine: Map<string | null, Hits> }>();

  useEffect(() => {
    if (!term) return;
    let live = true;
    const timer = setTimeout(() => {
      for (const id of machines) {
        void rpc("threads.search", {
          query: term, all_projects: true, include_archived: archived, archived_only: archived, limit: 100,
        }, id ?? undefined).catch(() => ({ threads: [] })).then(({ threads }) => {
          if (!live) return;
          const hits: Hits = new Map();
          for (const hit of threads) {
            if (hit.matched_seq != null) hits.set(hit.thread.id, hit);
          }
          setResult((old) => {
            const byMachine = new Map(old?.key === key ? old.byMachine : undefined);
            byMachine.set(id, hits);
            return { key, byMachine };
          });
        });
      }
    }, 250);
    return () => { live = false; clearTimeout(timer); };
    // The key includes the machine ids without restarting on every activity update.
  }, [key]);

  const messageHits = useMemo(() => {
    if (!term || result?.key !== key) return empty;
    const hits: Hits = new Map();
    for (const [machine, matches] of result.byMachine) {
      for (const [id, hit] of matches) {
        const owner = lists.ownerOf(id)?.machineId ?? (machine ? threadMachine(id) ?? machineHub().primaryMachineId : null);
        if (owner === machine) hits.set(id, hit);
      }
    }
    return hits;
  }, [result, lists, key, term]);
  const answered = result?.key === key ? result.byMachine.size : 0;
  return { messageHits, searching: !!term && answered < machines.length };
}

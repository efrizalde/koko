import { useEffect, useMemo, useState } from "react";
import { watchThreadHistory, type HistoryPage } from "../../../../packages/koko-client/src/threadHistorySearch";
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
    : [undefined];
  const key = JSON.stringify([term, archived, machines]);
  const [result, setResult] = useState<HistoryPage>();

  useEffect(() => {
    if (!term) return;
    return watchThreadHistory({
      key, term, machines, statuses: [archived], limit: 100, delay: 250,
    }, (id, params) => rpc("threads.search", params, id), setResult);
    // The key includes the machine ids without restarting on every activity update.
  }, [key]);

  const messageHits = useMemo(() => {
    if (!term || result?.key !== key) return empty;
    const hits: Hits = new Map();
    for (const hit of result.entries) {
      if (hit.matched_seq == null) continue;
      const id = hit.thread.id;
      const owner = lists.ownerOf(id)?.machineId ?? (hit.machineId ? threadMachine(id) ?? machineHub().primaryMachineId : undefined);
      if (owner === hit.machineId) hits.set(id, hit);
    }
    return hits;
  }, [result, lists, key, term]);
  return { messageHits, searching: !!term && machines.length > 0 && (result?.key !== key || !result.done) };
}

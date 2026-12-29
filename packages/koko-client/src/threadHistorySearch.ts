import type { MachineId, ThreadSearchHit, ThreadsSearchParams, ThreadsSearchResult } from "./types.ts";

export type HistoryHit = ThreadSearchHit & { machineId?: MachineId };
export interface HistoryPage {
  key: string;
  entries: HistoryHit[];
  done: boolean;
}

interface Search {
  key: string;
  term: string;
  machines: readonly (MachineId | undefined)[];
  statuses: readonly boolean[];
  limit: number;
  delay: number;
}

type Read = (machine: MachineId | undefined, params: ThreadsSearchParams) => Promise<ThreadsSearchResult>;

/** One search surface owns its requests. Independent machines and archive
 * pages publish as they finish. Disposing a query detaches late replies. */
export function watchThreadHistory(
  search: Search,
  read: Read,
  publish: (page: HistoryPage) => void,
  cache?: Map<string, Promise<HistoryHit[]>[]>,
): () => void {
  const { key, term, machines, statuses, limit } = search;
  let live = true;
  const timer = setTimeout(() => {
    let requests = cache?.get(key);
    if (!requests) {
      requests = machines.flatMap((machineId) => statuses.map(async (archived) => {
        const { threads } = await read(machineId, {
          all_projects: true, query: term || null, include_archived: archived, archived_only: archived, limit,
        });
        return threads.map((hit) => ({ ...hit, machineId }));
      }));
      if (cache && requests.length) {
        if (cache.size >= 8) cache.delete(cache.keys().next().value!);
        cache.set(key, requests);
      }
    }
    let left = requests.length;
    let entries: HistoryHit[] = [];
    const receive = (hits: HistoryHit[]) => {
      if (!live) return;
      entries = entries.concat(hits);
      publish({ key, entries, done: --left <= 0 });
    };
    if (!left) publish({ key, entries, done: true });
    for (const request of requests) {
      void request.then(receive, () => {
        if (cache?.get(key) === requests) cache.delete(key);
        receive([]);
      });
    }
  }, term && !cache?.has(key) ? search.delay : 0);
  return () => { live = false; clearTimeout(timer); };
}

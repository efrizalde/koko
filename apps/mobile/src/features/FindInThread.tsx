import { Working } from "../ui/Working";
// Find in thread: one search entry in the thread header opens this panel
// over the transcript, so the reading place underneath never moves. Typing
// searches the full stored history on the thread's own machine through
// `threads.find` (the same search desktop uses), lists each match with its
// role and snippet, and picking or stepping to a result jumps to it. The
// count is the daemon's whole-history total; more results load by offset.
// Closing hands the reading place back to the thread screen, which restores
// it. The composer is never touched. While the panel is open, new history
// refreshes the results under the selection: the same message stays
// selected, only its position number moves.
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import {
  FIND_PAGE,
  FIND_RENDER_PAGE,
  findCountLabel,
  findHitKey,
  findPreservedIndex,
  findRoleLabel,
  findStepIndex,
  type FindStatus,
} from "../state/findModel";
import type { ThreadFindHit } from "../state/protocol";
import { problemFor, rpc } from "../state/runtime";
import { IconButton, T, Tap } from "../ui/primitives";
import { SearchField } from "../ui/Search";
import { FindHighlightProvider, FindText } from "../ui/FindHighlight";
import { radius, space, useTheme } from "../ui/theme";

/** Typing settles this long before a search is sent. */
const DEBOUNCE_MS = 250;

/** Streaming settles this long before the open results refresh. */
const REFRESH_MS = 800;

/** The daemon's largest find page; a wider loaded window refreshes in pages. */
const FIND_MAX_PAGE = 1000;

const whenLabel = (hit: ThreadFindHit): string => {
  if (!hit.at) return "";
  const at = new Date(hit.at);
  return Number.isNaN(at.getTime())
    ? ""
    : at.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
};

/** The snippet with the match picked out, the way list search marks titles. */
function Snippet({ hit, query }: { hit: ThreadFindHit; query: string }) {
  return (
    <T variant="subhead" numberOfLines={2}>
      <FindHighlightProvider query={query}>
        <FindText text={hit.snippet} />
      </FindHighlightProvider>
    </T>
  );
}

export function FindInThread({
  threadId,
  machineName,
  machineOpen,
  historySeq,
  onJump,
  onClose,
}: {
  threadId: string;
  /** The thread's newest event; advancing history refreshes open results. */
  historySeq: number;
  /** The machine the thread lives on, for the offline line. */
  machineName: string;
  machineOpen: boolean;
  /** Picking or stepping to a result: the thread screen pages it in and scrolls to it. */
  onJump: (hit: ThreadFindHit, query: string) => void;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState("");
  const [status, setStatus] = useState<FindStatus>("idle");
  const [failure, setFailure] = useState("");
  const [hits, setHits] = useState<ThreadFindHit[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [index, setIndex] = useState(-1);
  const [renderCap, setRenderCap] = useState(FIND_RENDER_PAGE);
  const [paging, setPaging] = useState(false);
  /** The request whose answer may still land; typing supersedes the last. */
  const request = useRef(0);
  /** The history the shown results were searched at; null before any search. */
  const searchedSeq = useRef<number | null>(null);
  const historySeqRef = useRef(historySeq);
  historySeqRef.current = historySeq;
  /** The shown results, for a refresh that must not disturb the selection. */
  const live = useRef({ hits, index, searched, query, paging });
  live.current = { hits, index, searched, query, paging };

  useEffect(() => {
    const text = query.trim();
    setRenderCap(FIND_RENDER_PAGE);
    if (!text) {
      request.current++;
      searchedSeq.current = null;
      setStatus("idle");
      setFailure("");
      setHits([]);
      setTotal(null);
      setTruncated(false);
      setIndex(-1);
      return;
    }
    const id = ++request.current;
    const timer = setTimeout(() => {
      if (!machineOpen) {
        // An unreachable machine says so; it never reads as no matches.
        setStatus("failed");
        setFailure(`${machineName} is offline. Search needs that machine.`);
        setHits([]);
        setIndex(-1);
        return;
      }
      setStatus("searching");
      void rpc("threads.find", { thread_id: threadId, query: text, limit: FIND_PAGE }).then(
        (result) => {
          if (request.current !== id) return;
          setStatus("done");
          setFailure("");
          searchedSeq.current = historySeqRef.current;
          setSearched(text);
          setHits(result.hits);
          setTotal(result.total ?? null);
          setTruncated(!!result.truncated);
          setIndex(-1);
        },
        (error: unknown) => {
          if (request.current !== id) return;
          const problem = problemFor(error, "search this thread", { params: { thread_id: threadId } });
          setStatus("failed");
          setFailure(problem.body ? `${problem.title}. ${problem.body}` : problem.title);
          setHits([]);
          setIndex(-1);
        },
      );
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, threadId, machineName, machineOpen]);

  // New history while find is open (a streaming reply, a tool finishing):
  // search again quietly and keep the same message selected. The list never
  // blanks and the transcript never scrolls for a refresh.
  useEffect(() => {
    const shown = live.current;
    if (!machineOpen || !shown.searched || shown.query.trim() !== shown.searched) return;
    if (searchedSeq.current === null || searchedSeq.current === historySeq) return;
    const timer = setTimeout(() => {
      if (live.current.paging) return;
      const before = live.current;
      const id = ++request.current;
      void (async () => {
        try {
          const loadedWindow = Math.max(FIND_PAGE, before.hits.length);
          let next: ThreadFindHit[] = [];
          let result = await rpc("threads.find", {
            thread_id: threadId,
            query: before.searched,
            limit: Math.min(FIND_MAX_PAGE, loadedWindow),
          });
          next = result.hits;
          while (next.length < loadedWindow && result.truncated) {
            result = await rpc("threads.find", {
              thread_id: threadId,
              query: before.searched,
              limit: Math.min(FIND_MAX_PAGE, loadedWindow - next.length),
              offset: next.length,
            });
            if (!result.hits.length) break;
            next = [...next, ...result.hits];
          }
          if (request.current !== id || live.current.searched !== before.searched) return;
          const at = findPreservedIndex(live.current.hits, live.current.index, next);
          searchedSeq.current = historySeq;
          setStatus("done");
          setFailure("");
          setHits(next);
          setTotal(result.total ?? null);
          setTruncated(!!result.truncated);
          setIndex(at);
          if (at >= 0) setRenderCap((cap) => Math.max(cap, at + 1));
        } catch {
          // A failed refresh keeps the results already shown; the next
          // history change tries again.
        }
      })();
    }, REFRESH_MS);
    return () => clearTimeout(timer);
  }, [historySeq, machineOpen, threadId, query, searched, paging]);

  const loadMore = async (): Promise<ThreadFindHit[]> => {
    if (paging || !truncated) return hits;
    const id = request.current;
    setPaging(true);
    try {
      const result = await rpc("threads.find", {
        thread_id: threadId,
        query: searched,
        limit: FIND_PAGE,
        offset: hits.length,
      });
      if (request.current !== id) return hits;
      const next = [...hits, ...result.hits];
      setHits(next);
      setTotal(result.total ?? total);
      setTruncated(!!result.truncated);
      return next;
    } catch (error) {
      if (request.current === id) {
        const problem = problemFor(error, "search this thread", { params: { thread_id: threadId } });
        setFailure(problem.body ? `${problem.title}. ${problem.body}` : problem.title);
      }
      return hits;
    } finally {
      setPaging(false);
    }
  };

  const pick = (at: number, list: ThreadFindHit[] = hits) => {
    const hit = list[at];
    if (!hit) return;
    setIndex(at);
    onJump(hit, searched);
  };

  const step = (backwards: boolean) => {
    if (!hits.length) return;
    // Past the loaded page, the next match comes in with its page instead of
    // wrapping early and pretending the history ends there.
    if (!backwards && index >= hits.length - 1 && truncated) {
      void loadMore().then((next) => {
        if (next.length > hits.length) pick(hits.length, next);
        else pick(0, next);
      });
      return;
    }
    pick(findStepIndex(index, hits.length, backwards));
  };

  const shown = hits.slice(0, renderCap);
  const moreShown = shown.length < hits.length;
  const count = findCountLabel({ status, index, loaded: hits.length, total, truncated });
  return (
    <View
      style={{
        marginHorizontal: space.md,
        padding: space.sm,
        gap: space.sm,
        borderRadius: radius.lg,
        borderWidth: 0.5,
        borderColor: colors.line,
        backgroundColor: colors.surface,
        boxShadow: "0 8px 28px #0000002e",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <View style={{ flex: 1 }}>
          <SearchField
            value={query}
            onChangeText={setQuery}
            placeholder="Find in thread"
            autoFocus
            onSubmit={() => step(false)}
          />
        </View>
        <IconButton name="chevron.up.circle" label="Previous match" disabled={!hits.length} onPress={() => step(true)} />
        <IconButton name="chevron.down.circle" label="Next match" disabled={!hits.length} onPress={() => step(false)} />
        <IconButton name="xmark" label="Close find" onPress={onClose} />
      </View>
      {!!query.trim() && (
        <T
          variant="footnote"
          tone={status === "failed" ? "negative" : "secondary"}
          accessibilityLiveRegion="polite"
          style={{ paddingHorizontal: space.xs, fontVariant: ["tabular-nums"] }}
        >
          {status === "failed" ? failure : count}
          {status === "done" && hits.length > 0
            ? ` · Showing ${shown.length} of ${total ?? hits.length}${total == null && truncated ? "+" : ""}`
            : ""}
        </T>
      )}
      {shown.length > 0 && (
        <ScrollView
          style={{ maxHeight: 320 }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {shown.map((hit, at) => (
            <Tap
              key={findHitKey(hit)}
              label={`${findRoleLabel(hit)}: ${hit.snippet}`}
              selected={at === index}
              feedback="highlight"
              onPress={() => pick(at)}
              style={{
                gap: 2,
                minHeight: 44,
                paddingVertical: space.sm,
                paddingHorizontal: space.sm,
                borderRadius: radius.sm,
                backgroundColor: at === index ? colors.accentSoft : "transparent",
              }}
            >
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <T variant="footnote" tone="secondary" style={{ fontWeight: "600" }}>
                  {findRoleLabel(hit)}
                </T>
                {!!whenLabel(hit) && (
                  <T variant="footnote" tone="muted">
                    {whenLabel(hit)}
                  </T>
                )}
              </View>
              <Snippet hit={hit} query={searched} />
            </Tap>
          ))}
          {(moreShown || truncated) && (
            <Tap
              label="Show more results"
              feedback="highlight"
              onPress={() => {
                setRenderCap((cap) => cap + FIND_RENDER_PAGE);
                if (!moreShown) void loadMore();
              }}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm }}
            >
              {paging ? <Working label="Loading…" /> : <T variant="label" tone="accent">
                {total == null
                    ? "Show more results"
                    : `Show more (${total - shown.length} more)`}
              </T>}
            </Tap>
          )}
        </ScrollView>
      )}
    </View>
  );
}

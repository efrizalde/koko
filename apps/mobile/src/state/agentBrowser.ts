// The browser an agent has open in a thread: one feed per thread, shared by the bar above the
// composer (words only, so no pictures travel) and the live screen.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { BrowserFeed, BrowserHands } from "../../../../packages/koko-client/src/browserLive";
import type { BrowserCommand, BrowserPicture, BrowserView, KokoClient } from "./protocol";
import { ownerClient } from "./machineRequests";
import { errorText, onEnvironmentReset } from "./runtime";

type Entry = {
  view: BrowserView | null;
  picture: BrowserPicture | null;
  feed: BrowserFeed;
  hands: BrowserHands;
  /** What is on screen now, with the picture size each needs: 0 for the words alone. */
  followers: Map<object, number>;
};
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const publish = () => listeners.forEach((fn) => fn());

function reach(threadId: string): KokoClient {
  const client = ownerClient({ threadId });
  if (!client) throw new Error("Connect to your computer to continue.");
  return client;
}

function entryFor(threadId: string): Entry {
  const known = entries.get(threadId);
  if (known) return known;
  const entry: Entry = {
    view: null,
    picture: null,
    followers: new Map(),
    feed: new BrowserFeed(
      async (params) => reach(threadId).call("browser.frame", { thread_id: threadId, ...params }),
      (view) => {
        entry.view = view;
        if (!view) entry.picture = null;
        publish();
      },
      (picture) => {
        entry.picture = picture;
        publish();
      },
    ),
    hands: new BrowserHands(
      async (events) => reach(threadId).call("browser.input", { thread_id: threadId, events }),
      (error) => failures.forEach((fn) => fn(threadId, errorText(error, "use the browser"))),
    ),
  };
  entry.feed.size(0);
  entries.set(threadId, entry);
  return entry;
}

const failures = new Set<(threadId: string, message: string) => void>();
/** Hear about taps and keys that did not arrive. */
export function onBrowserInputFailed(fn: (threadId: string, message: string) => void) {
  failures.add(fn);
  return () => {
    failures.delete(fn);
  };
}

function follow(entry: Entry) {
  const edges = [...entry.followers.values()];
  entry.feed.size(Math.max(0, ...edges));
  entry.feed.show(edges.length > 0 && AppState.currentState === "active");
}
AppState.addEventListener("change", () => entries.forEach(follow));
onEnvironmentReset(() => {
  entries.forEach((entry) => entry.feed.stop());
  entries.clear();
  publish();
});

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
export const useBrowserView = (threadId: string) => useSyncExternalStore(subscribe, () => entries.get(threadId)?.view ?? null);
export const useBrowserPicture = (threadId: string) => useSyncExternalStore(subscribe, () => entries.get(threadId)?.picture ?? null);

/** Follow the thread's browser while `on`, with pictures of this longest edge, or 0 for none. */
export function useFollowBrowser(threadId: string, on: boolean, edge: number) {
  const me = useRef({}).current;
  useEffect(() => {
    if (!on || !threadId) return;
    const entry = entryFor(threadId);
    entry.followers.set(me, edge);
    follow(entry);
    return () => {
      entry.followers.delete(me);
      follow(entry);
    };
  }, [threadId, on, edge]);
}

export const browserHands = (threadId: string) => entryFor(threadId).hands;

/** Run a command and show its answer at once. */
export async function browserCommand(threadId: string, command: BrowserCommand) {
  entryFor(threadId).feed.take(await reach(threadId).call("browser.command", { thread_id: threadId, command }));
}

/** One look, to learn whether the thread has a browser open. */
export const peekBrowser = (threadId: string) => void entryFor(threadId).feed.peek();

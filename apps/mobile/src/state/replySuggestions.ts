// Device-local store + React hooks for reply suggestions. The rules live in
// `replySuggestionsModel.ts`; this file only persists the optional aggregate
// style profile (never message text), a small settings toggle and reset, and
// exposes feed-friendly hooks. Nothing here calls the daemon or sends a
// message: suggestions are text for the reader to edit/send.
import { File, Paths } from "expo-file-system";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  deriveReplySuggestions,
  emptyReplyStyleProfile,
  latestUserMessageKey,
  learnReplyStyleFromBlocks,
  learnReplyStyleSample,
  parseReplyStyleProfile,
  parseReplyModel,
  type ReplyModelPreference,
  type ReplySuggestion,
  type ReplySuggestionAnchor,
  type ReplySuggestionBlock,
  type ReplySuggestionInput,
  type ReplySuggestionSet,
  type ReplyStyleProfile,
} from "./replySuggestionsModel";
import type { Thread } from "./protocol";
import { useThreadPreviewInputs } from "./runtime";

export interface ReplySuggestionSettings {
  enabled: boolean;
  personalization: boolean;
  model: ReplyModelPreference;
}

export interface ReplySuggestionHookOptions {
  /** 2..4; defaults to 3. */
  max?: number;
  /** Learn from `blocks` when the latest user message changes (default true). */
  learn?: boolean;
}

export interface ReplySuggestionsResult {
  suggestions: ReplySuggestion[];
  anchor: ReplySuggestionAnchor | null;
  personalizationEnabled: boolean;
}

interface StoredState {
  settings: ReplySuggestionSettings;
  profile: ReplyStyleProfile;
}

const DEFAULTS: ReplySuggestionSettings = { enabled: true, personalization: true, model: "on-device" };

const file = () => new File(Paths.document, "koko-reply-suggestions.json");

function defaultState(): StoredState {
  return { settings: { ...DEFAULTS }, profile: emptyReplyStyleProfile() };
}

function readStoredState(): StoredState {
  if (Platform.OS === "web") return defaultState();
  try {
    const saved = file();
    if (!saved.exists) return defaultState();
    const raw = JSON.parse(saved.textSync()) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultState();
    const record = raw as Record<string, unknown>;
    return {
      settings: {
        enabled: record.enabled !== false,
        personalization: record.personalization !== false,
        model: parseReplyModel(record.model),
      },
      profile: parseReplyStyleProfile(record.profile),
    };
  } catch {
    return defaultState();
  }
}

let state: StoredState = readStoredState();
const listeners = new Set<() => void>();
let writeTimer: ReturnType<typeof setTimeout> | undefined;

function publish(next: StoredState, force = false) {
  if (
    !force &&
    next.settings.enabled === state.settings.enabled &&
    next.settings.personalization === state.settings.personalization &&
    next.settings.model === state.settings.model &&
    next.profile === state.profile
  ) {
    return;
  }
  state = next;
  listeners.forEach((fn) => fn());
  if (Platform.OS === "web") return;
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    try {
      const saved = file();
      if (!saved.exists) saved.create();
      saved.writeSync(
        JSON.stringify({
          enabled: state.settings.enabled,
          personalization: state.settings.personalization,
          model: state.settings.model,
          profile: state.profile,
        }),
      );
    } catch {
      // Local convenience; the next change writes it again.
    }
  }, 400);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const readState = () => state;

function setReplyModel(model: ReplyModelPreference) {
  publish({ ...state, settings: { ...state.settings, model } });
}

export function setReplySuggestionsEnabled(enabled: boolean) {
  publish({ ...state, settings: { ...state.settings, enabled: !!enabled } });
}

export function setReplyPersonalizationEnabled(personalization: boolean) {
  publish({ ...state, settings: { ...state.settings, personalization: !!personalization } });
}

/** Forget the learned writing-style profile; settings stay as they are. */
export function resetReplyStyleProfile() {
  publish({ ...state, profile: emptyReplyStyleProfile() }, true);
}

/** Learn from one of the reader's own messages (for example on send). */
export function recordReplyStyleText(text: string, key?: string | null) {
  if (!state.settings.enabled || !state.settings.personalization) return;
  const profile = learnReplyStyleSample(state.profile, text, key);
  if (profile !== state.profile) publish({ ...state, profile });
}

/** Learn from the recent user messages already in a thread snapshot. */
export function recordReplyStyleFromBlocks(
  threadId: string | null | undefined,
  blocks: readonly ReplySuggestionBlock[] | null | undefined,
  now = Date.now(),
) {
  if (!state.settings.enabled || !state.settings.personalization) return;
  const profile = learnReplyStyleFromBlocks(state.profile, threadId, blocks, now);
  if (profile !== state.profile) publish({ ...state, profile });
}

/** Settings, profile sample count, and local-only mutation helpers for a settings row. */
export function useReplySuggestionSettings() {
  const snapshot = useSyncExternalStore(subscribe, readState, readState);
  return {
    enabled: snapshot.settings.enabled,
    personalization: snapshot.settings.personalization,
    model: snapshot.settings.model,
    setModel: setReplyModel,
    profileSamples: snapshot.profile.samples,
    setEnabled: setReplySuggestionsEnabled,
    setPersonalization: setReplyPersonalizationEnabled,
    resetProfile: resetReplyStyleProfile,
  };
}

const NO_RESULT: ReplySuggestionsResult = {
  suggestions: [],
  anchor: null,
  personalizationEnabled: false,
};

/**
 * Suggestions for a thread snapshot the caller already has (for example a
 * transcript or activity card with `blocks`). Recomputes only when the input,
 * settings or profile change; never starts a turn or touches the network.
 */
export function useReplySuggestions(
  input: ReplySuggestionInput | null | undefined,
  options?: ReplySuggestionHookOptions,
): ReplySuggestionsResult {
  const snapshot = useSyncExternalStore(subscribe, readState, readState);
  const enabled = snapshot.settings.enabled;
  const personalization = snapshot.settings.personalization;
  const profile = snapshot.profile;
  const max = options?.max;
  const learn = options?.learn !== false;
  const blocksRef = useRef<readonly ReplySuggestionBlock[] | null>(input?.blocks ?? null);
  blocksRef.current = input?.blocks ?? null;

  const set = useMemo<ReplySuggestionSet | null>(() => {
    if (!input || !enabled) return null;
    return deriveReplySuggestions(input, {
      max,
      personalization,
      profile: personalization ? profile : null,
    });
  }, [input, enabled, personalization, profile, max]);

  const threadId = input?.threadId ?? "";
  const latestKey = useMemo(
    () => (input?.blocks ? latestUserMessageKey(input.blocks, threadId) : null),
    [input?.blocks, threadId],
  );
  useEffect(() => {
    if (!enabled || !personalization || !learn || !latestKey) return;
    const blocks = blocksRef.current;
    if (blocks) recordReplyStyleFromBlocks(threadId, blocks);
  }, [enabled, personalization, learn, latestKey, threadId]);

  return useMemo(() => {
    if (!set) return { ...NO_RESULT, personalizationEnabled: personalization };
    return {
      suggestions: set.suggestions,
      anchor: set.anchor,
      personalizationEnabled: personalization,
    };
  }, [set, personalization]);
}

/** Use a matching cached transcript tail when available, without loading threads while scrolling. */
export function useFeedReplySuggestions(
  thread: Thread,
  options?: ReplySuggestionHookOptions,
): ReplySuggestionsResult {
  const threadId = thread.id;
  const preview = useThreadPreviewInputs(threadId);
  const blocks = preview.lastSeq === thread.last_seq ? preview.recentBlocks : undefined;
  const reply = thread.latest_reply_preview ?? null;
  const input = useMemo<ReplySuggestionInput | null>(() => {
    if (!threadId) return null;
    return {
      threadId,
      title: thread.title ?? null,
      status: thread.status ?? null,
      lastSeq: thread.last_seq ?? null,
      blocks,
      reply,
    };
  }, [threadId, thread.title, thread.status, thread.last_seq, blocks, reply]);
  return useReplySuggestions(input, { ...options, learn: false });
}

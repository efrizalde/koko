import { useCallback, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { RECAP_FOOTNOTE, recapMetaLabel, recapView, STALE_DETAIL, STALE_LABEL } from "../../../../packages/koko-client/src/recap";
import type { ThreadRecapState } from "../state/protocol";
import { errorText, rpc } from "../state/runtime";
import { Markdown } from "../ui/Markdown";
import { Button, Empty, T } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";

const GENERATING_POLL_MS = 2000;

/**
 * A thread's cached recap: a generated summary of its settled history, made
 * on the thread's machine. The header names when it was generated and
 * through which turn; newer turns mark it stale; generating never blocks
 * reading it or the conversation.
 */
export function ThreadRecap({ threadId, active }: { threadId: string; active: boolean }) {
  const { colors } = useTheme();
  const [state, setState] = useState<ThreadRecapState | null | "failed">(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await rpc("threads.recap.get", { thread_id: threadId });
      if (live.current) {
        setState(next);
        setLoadError(null);
      }
    } catch (e) {
      if (live.current) {
        setState((current) => (current && current !== "failed" ? current : "failed"));
        setLoadError(e);
      }
    }
  }, [threadId]);

  // The inspector keeps panes mounted; re-read when this one comes forward so
  // staleness reflects turns that landed while it was hidden.
  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  const view = recapView(state);
  const generating = view.kind === "empty" || view.kind === "ready" ? view.generating : false;
  useEffect(() => {
    if (!generating || !active) return;
    const timer = setInterval(() => {
      void load();
    }, GENERATING_POLL_MS);
    return () => clearInterval(timer);
  }, [generating, active, load]);

  const generate = useCallback(async () => {
    try {
      const next = await rpc("threads.recap.generate", { thread_id: threadId });
      if (live.current) {
        setState(next);
        setLoadError(null);
      }
    } catch (e) {
      if (live.current) setLoadError(e);
    }
  }, [threadId]);

  if (view.kind === "loading") {
    return (
      <View style={{ gap: space.md }}>
        <T variant="footnote" tone="secondary">
          Loading recap…
        </T>
      </View>
    );
  }
  if (view.kind === "unavailable") {
    return (
      <Empty
        icon="clock.arrow.circlepath"
        title="Recap unavailable"
        detail={errorText(loadError, "load the recap")}
        action={
          <Button size="medium" onPress={() => void load()}>
            Try again
          </Button>
        }
      />
    );
  }

  const recap = state && state !== "failed" ? state.recap : null;
  return (
    <View style={{ gap: space.lg }}>
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <T variant="headline" accessibilityRole="header" style={{ flex: 1 }}>
            Recap
          </T>
          {/* With no recap yet, the empty state owns the one prominent action. */}
          {recap ? (
            <Button size="small" busy={generating} onPress={() => void generate()}>
              {generating ? "Generating" : "Regenerate"}
            </Button>
          ) : null}
        </View>
        {recap ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <T variant="footnote" tone="secondary">
              {recapMetaLabel(recap.generated_at, recap.turn_count)}
            </T>
            {recap.stale ? (
              <View
                accessible
                accessibilityLabel={`${STALE_LABEL}. ${STALE_DETAIL}.`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: radius.full,
                  backgroundColor: colors.warningSoft,
                }}
              >
                <T variant="caption" tone="warning" style={{ fontWeight: "600" }}>
                  {STALE_LABEL}
                </T>
                <T variant="caption" tone="warning">
                  {STALE_DETAIL}
                </T>
              </View>
            ) : null}
          </View>
        ) : null}
        {generating ? (
          <T variant="footnote" tone="secondary">
            Generating a recap on this thread's machine…
          </T>
        ) : null}
        {view.error ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
            <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
              {view.error}
            </T>
            <Button size="small" role="plain" onPress={() => void generate()}>
              Retry
            </Button>
          </View>
        ) : null}
        {loadError && state !== "failed" ? (
          <T variant="footnote" tone="secondary">
            {errorText(loadError, "generate the recap")}
          </T>
        ) : null}
      </View>
      {recap ? (
        <View style={{ gap: space.lg }}>
          <Markdown text={recap.text} />
          <T variant="footnote" tone="muted">
            {RECAP_FOOTNOTE}
          </T>
        </View>
      ) : (
        <Empty
          icon="clock.arrow.circlepath"
          title="No recap yet"
          detail="Generate a summary of this thread so far: its objective, decisions, current state, and open items. It is cached with the thread and marked stale as new turns land."
          action={
            <Button size="medium" role="prominent" busy={generating} onPress={() => void generate()}>
              {generating ? "Generating" : "Generate recap"}
            </Button>
          }
        />
      )}
    </View>
  );
}

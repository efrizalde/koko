// Mobile diff line comments (#105): the tappable patch, the editor a line
// tap opens, the queued cards under their file, and the bar that hands
// the queue to the composer. Quoted lines use the reader's diff palette,
// so a comment matches the diff it annotates. Anchoring, stale marking,
// and serialization live in `diffCommentModel.ts`.
import * as Clipboard from "expo-clipboard";
import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { composerSeed, seedComposerText } from "../state/draft";
import {
  clearDiffComments,
  diffCommentLabel,
  MAX_QUOTED_LINES,
  parsePatchLines,
  queueDiffComment,
  quoteRange,
  recheckDiffCommentsAgainstThread,
  revalidateDiffComments,
  removeDiffComment,
  serializeDiffComments,
  staleDiffComments,
  diffCommentsFor,
  subscribeDiffComments,
  updateDiffComment,
  type DiffComment,
  type DiffCommentSide,
  type PatchLine,
  type QuotedLine,
} from "../state/diffCommentModel";
import { useDiffDisplay } from "../state/diffDisplay";
import {
  diffPaletteColors,
  hideWhitespaceOnlyPatch,
  whitespaceHiddenLabel,
} from "../state/diffDisplayModel";
import { onThreadEvent, rpc } from "../state/runtime";
import { Button, Field, IconButton, T } from "../ui/primitives";
import { scaleFont, scaleLine } from "../ui/textScale";
import { MONO, radius, space, useTextScale, useTheme } from "../ui/theme";
import { showToast } from "../ui/Toast";

function useDiffComments(threadId: string): DiffComment[] {
  return useSyncExternalStore(
    subscribeDiffComments,
    () => diffCommentsFor(threadId),
    () => diffCommentsFor(threadId),
  );
}

interface Draft {
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
}

function useDiffInk() {
  const { colors, dark } = useTheme();
  const { diffDisplay } = useDiffDisplay();
  const palette = diffPaletteColors(diffDisplay.palette, {
    add: colors.positive,
    del: colors.negative,
  });
  const wash = dark ? "29" : "1F";
  return {
    colors,
    colorblind: diffDisplay.palette === "colorblind",
    ink: { add: palette.add, del: palette.del, ctx: colors.ink, hunk: colors.secondary, header: colors.secondary },
    fill: { add: palette.add + wash, del: palette.del + wash },
  };
}

function QuotedLines({ quoted }: { quoted: readonly QuotedLine[] }) {
  const { textScale } = useTextScale();
  const { colorblind, ink, fill } = useDiffInk();
  return (
    <ScrollView
      horizontal
      style={{ borderRadius: radius.sm }}
      contentContainerStyle={{ flexGrow: 1 }}
    >
      <View style={{ flexGrow: 1 }}>
        {quoted.map((line, i) => {
          const edgeBar = colorblind && (line.kind === "add" || line.kind === "del");
          return (
            <View
              key={i}
              style={{
                flexGrow: 1,
                paddingStart: edgeBar ? 9 : space.md,
                paddingEnd: space.md,
                backgroundColor: line.kind === "ctx" ? undefined : fill[line.kind],
                ...(edgeBar
                  ? {
                      borderStartWidth: 3,
                      borderStartColor: ink[line.kind],
                      borderStyle: line.kind === "del" ? ("dashed" as const) : ("solid" as const),
                    }
                  : null),
              }}
            >
              <Text
                selectable
                style={{
                  fontFamily: MONO,
                  fontSize: scaleFont(13, textScale),
                  lineHeight: scaleLine(21, textScale),
                  color: ink[line.kind],
                }}
              >
                {`${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.text || " "}`}
              </Text>
            </View>
          );
        })}
      </View>
    </ScrollView>
  );
}

const cardStyle = (line: string, surface: string) => ({
  gap: space.sm,
  padding: space.md,
  borderWidth: 1,
  borderColor: line,
  borderRadius: radius.md,
  backgroundColor: surface,
});

/**
 * One file's patch with tappable lines. A tap starts a comment on that
 * line; a second tap on the same side while the editor is open extends
 * the range to that line. Queueing never sends.
 */
export function CommentablePatch({
  threadId,
  path,
  source,
  patch,
  truncated,
  discarded,
}: {
  threadId: string;
  path: string;
  source: string;
  patch: string;
  truncated: boolean;
  discarded: boolean;
}) {
  const { colors, colorblind, ink, fill } = useDiffInk();
  const { textScale } = useTextScale();
  const { diffDisplay } = useDiffDisplay();
  const [draft, setDraft] = useState<Draft | null>(null);
  const filtered = useMemo(
    () => (diffDisplay.hideWhitespace ? hideWhitespaceOnlyPatch(patch) : null),
    [patch, diffDisplay.hideWhitespace],
  );
  const shown = filtered?.text ?? patch;
  const lines = useMemo(() => parsePatchLines(shown), [shown]);
  const commentable = lines.some((line) => line.kind === "add" || line.kind === "del" || line.kind === "ctx");

  // A refreshed patch revalidates this file's queue from this source. A
  // truncated patch cannot prove a quote vanished, so it never stales one.
  useEffect(() => {
    if (!truncated) revalidateDiffComments(threadId, path, source, shown);
  }, [threadId, path, source, shown, truncated]);
  useEffect(() => {
    if (discarded) staleDiffComments(threadId, source);
  }, [threadId, source, discarded]);

  const pick = (line: PatchLine) => {
    const side: DiffCommentSide = line.kind === "del" ? "old" : "new";
    const no = side === "new" ? line.newNo : line.oldNo;
    if (no == null) return;
    setDraft((current) =>
      current && current.side === side
        ? { ...current, endLine: no }
        : { side, startLine: no, endLine: no },
    );
  };
  const selected = (line: PatchLine) => {
    if (!draft) return false;
    const no = draft.side === "new" ? line.newNo : line.oldNo;
    if (no == null) return false;
    const [lo, hi] =
      draft.startLine <= draft.endLine
        ? [draft.startLine, draft.endLine]
        : [draft.endLine, draft.startLine];
    return no >= lo && no <= hi;
  };
  const note = filtered
    ? filtered.whitespaceOnly
      ? "Whitespace-only changes hidden."
      : whitespaceHiddenLabel(filtered.hiddenHunks, filtered.hiddenLines)
    : null;

  return (
    <View style={{ gap: space.sm }}>
      <View
        style={{
          backgroundColor: colors.code,
          borderRadius: radius.md,
          borderCurve: "continuous",
          overflow: "hidden",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingStart: 15,
            paddingEnd: 4,
          }}
        >
          <T variant="footnote" tone="secondary">
            Changes
          </T>
          <IconButton
            name="doc.on.doc"
            label="Copy code"
            onPress={() => void Clipboard.setStringAsync(patch)}
          />
        </View>
        <ScrollView horizontal contentContainerStyle={{ paddingBottom: 18, flexGrow: 1 }}>
          <View style={{ flexGrow: 1 }}>
            {lines.map((line, i) => {
              const tappable = line.kind === "add" || line.kind === "del" || line.kind === "ctx";
              const washed = selected(line);
              const body = (
                <Text
                  selectable={!tappable}
                  style={{
                    fontFamily: MONO,
                    fontSize: scaleFont(13, textScale),
                    lineHeight: scaleLine(21, textScale),
                    color: ink[line.kind],
                  }}
                >
                  {line.raw || " "}
                </Text>
              );
              const edgeBar = colorblind && (line.kind === "add" || line.kind === "del");
              const rowStyle = {
                paddingStart: edgeBar ? 13 : 16,
                paddingEnd: 16,
                flexGrow: 1,
                minHeight: 24,
                justifyContent: "center" as const,
                backgroundColor: washed
                  ? colors.accentSoft
                  : line.kind === "add" || line.kind === "del"
                    ? fill[line.kind]
                    : undefined,
                ...(edgeBar
                  ? {
                      borderStartWidth: 3,
                      borderStartColor: ink[line.kind],
                      borderStyle: line.kind === "del" ? ("dashed" as const) : ("solid" as const),
                    }
                  : null),
              };
              return tappable ? (
                <Pressable
                  key={i}
                  accessibilityRole="button"
                  accessibilityLabel={`Comment on ${path} line ${line.kind === "del" ? line.oldNo : line.newNo}${line.kind === "del" ? ", removed" : ""}`}
                  accessibilityState={{ selected: washed }}
                  onPress={() => pick(line)}
                  style={rowStyle}
                >
                  {body}
                </Pressable>
              ) : (
                <View key={i} style={rowStyle}>
                  {body}
                </View>
              );
            })}
            {note ? (
              <View style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
                <T variant="footnote" tone="muted">
                  {note}
                </T>
              </View>
            ) : null}
          </View>
        </ScrollView>
      </View>
      {draft ? (
        <DiffCommentEditor
          threadId={threadId}
          path={path}
          source={source}
          lines={lines}
          draft={draft}
          onClose={() => setDraft(null)}
        />
      ) : commentable ? (
        <T variant="footnote" tone="muted">
          Tap a line to comment on it.
        </T>
      ) : null}
    </View>
  );
}

function DiffCommentEditor({
  threadId,
  path,
  source,
  lines,
  draft,
  onClose,
}: {
  threadId: string;
  path: string;
  source: string;
  lines: readonly PatchLine[];
  draft: Draft;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  const [text, setText] = useState("");
  const quotedAll = quoteRange(lines, draft.side, draft.startLine, draft.endLine, MAX_QUOTED_LINES + 1);
  const truncated = quotedAll.length > MAX_QUOTED_LINES;
  const quoted = truncated ? quotedAll.slice(0, MAX_QUOTED_LINES) : quotedAll;
  const label = diffCommentLabel({ path, ...draft });
  const queue = () => {
    if (!text.trim() || !quoted.length) return;
    const [startLine, endLine] =
      draft.startLine <= draft.endLine
        ? [draft.startLine, draft.endLine]
        : [draft.endLine, draft.startLine];
    const added = queueDiffComment(threadId, {
      id: randomUUID(),
      path,
      side: draft.side,
      startLine,
      endLine,
      quoted,
      ...(truncated ? { truncated: true } : {}),
      text: text.trim(),
      stale: false,
      source,
    });
    if (!added) {
      showToast("The comment queue is full. Send or remove some comments first.");
      return;
    }
    showToast(`Comment queued on ${label}`);
    onClose();
  };
  return (
    <View style={cardStyle(colors.line, colors.surface)}>
      <T variant="label" numberOfLines={1} ellipsizeMode="middle">
        {`Comment on ${label}`}
      </T>
      <QuotedLines quoted={quoted} />
      {truncated ? (
        <T variant="footnote" tone="muted">
          {`Quote shows the first ${MAX_QUOTED_LINES} lines.`}
        </T>
      ) : null}
      <Field
        label={`Comment on ${label}`}
        hideLabel
        value={text}
        onChangeText={setText}
        placeholder="Your comment on these lines"
        multiline
        autoFocus
      />
      <T variant="footnote" tone="muted">
        Tap another line to extend the range.
      </T>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
        <Button role="plain" size="medium" onPress={onClose}>
          Cancel
        </Button>
        <Button role="prominent" size="medium" disabled={!text.trim() || !quoted.length} onPress={queue}>
          Queue
        </Button>
      </View>
    </View>
  );
}

/** One file's queued comments, editable and removable before sending. */
export function DiffCommentCards({ threadId, path }: { threadId: string; path: string }) {
  const comments = useDiffComments(threadId).filter((comment) => comment.path === path);
  if (!comments.length) return null;
  return (
    <View style={{ gap: space.sm }}>
      {comments.map((comment) => (
        <DiffCommentCard key={comment.id} threadId={threadId} comment={comment} />
      ))}
    </View>
  );
}

function DiffCommentCard({ threadId, comment }: { threadId: string; comment: DiffComment }) {
  const { colors } = useTheme();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(comment.text);
  const label = diffCommentLabel(comment);
  return (
    <View style={cardStyle(colors.line, colors.surface)}>
      <View style={{ gap: space.xs }}>
        <T variant="label" numberOfLines={1} ellipsizeMode="middle">
          {label}
        </T>
        {comment.stale ? (
          <T variant="footnote" tone="warning">
            Stale, code changed since
          </T>
        ) : null}
      </View>
      <QuotedLines quoted={comment.quoted} />
      {comment.truncated ? (
        <T variant="footnote" tone="muted">
          {`Quote shows the first ${MAX_QUOTED_LINES} lines.`}
        </T>
      ) : null}
      {editing ? (
        <>
          <Field
            label={`Comment on ${label}`}
            hideLabel
            value={text}
            onChangeText={setText}
            multiline
            autoFocus
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
            <Button role="plain" size="medium" onPress={() => setEditing(false)}>
              Cancel
            </Button>
            <Button
              role="prominent"
              size="medium"
              disabled={!text.trim()}
              onPress={() => {
                updateDiffComment(threadId, comment.id, text.trim());
                setEditing(false);
              }}
            >
              Save
            </Button>
          </View>
        </>
      ) : (
        <>
          <T variant="body">{comment.text}</T>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
            <Button
              role="plain"
              size="medium"
              label={`Edit comment on ${label}`}
              onPress={() => {
                setText(comment.text);
                setEditing(true);
              }}
            >
              Edit
            </Button>
            <Button
              role="destructive"
              size="medium"
              label={`Remove comment on ${label}`}
              onPress={() => removeDiffComment(threadId, comment.id)}
            >
              Remove
            </Button>
          </View>
        </>
      )}
    </View>
  );
}

/** Thread patches being fetched for a recheck, so every mounted bar shares one read. */
const recheckInFlight = new Map<string, Promise<void>>();

/**
 * The queue bar: how many comments wait, how many went stale, and the one
 * explicit handoff. Sending seeds the blocks into the composer draft and
 * clears the queue; it never sends the message itself.
 */
export function DiffCommentBar({ threadId, spaced = false }: { threadId: string; spaced?: boolean }) {
  const { colors } = useTheme();
  const comments = useDiffComments(threadId);
  // A comment anchored in one turn is not rechecked by that turn's own
  // patch, which never changes. Recheck it against the cumulative thread
  // patch when the bar mounts, when the queue changes, and after a later
  // turn completes, so changed quoted lines read stale before sending.
  const recheckPaths = [
    ...new Set(
      comments
        .filter(
          (comment) =>
            !comment.stale &&
            comment.side === "new" &&
            comment.source.startsWith("turn:") &&
            comment.quoted.length > 0 &&
            comment.quoted.every((line) => line.kind === "add"),
        )
        .map((comment) => comment.path),
    ),
  ];
  const recheckKey = recheckPaths.join("\n");
  const [recheckNonce, setRecheckNonce] = useState(0);
  useEffect(
    () =>
      onThreadEvent((event) => {
        if (
          event.thread_id === threadId &&
          (event.kind === "turn_completed" || event.kind === "workspace_reverted")
        )
          setRecheckNonce((n) => n + 1);
      }),
    [threadId],
  );
  useEffect(() => {
    if (!recheckKey) return;
    const key = `${threadId}\n${recheckKey}`;
    if (recheckInFlight.has(key)) return;
    const run = (async () => {
      for (const path of recheckKey.split("\n")) {
        try {
          const result = await rpc("threads.diff", {
            thread_id: threadId,
            path,
            include_patch: true,
          });
          if (!result.patch_truncated)
            recheckDiffCommentsAgainstThread(threadId, path, result.patch);
        } catch {
          // An away machine or a thread with no checkpoint yet leaves
          // the queue as it is.
        }
      }
    })();
    recheckInFlight.set(key, run);
    void run.finally(() => {
      if (recheckInFlight.get(key) === run) recheckInFlight.delete(key);
    });
  }, [threadId, recheckKey, recheckNonce]);
  if (!comments.length) return null;
  const stale = comments.filter((comment) => comment.stale).length;
  const send = () => {
    const pending = composerSeed(threadId);
    const blocks = serializeDiffComments(comments);
    seedComposerText(threadId, pending ? `${pending}\n\n${blocks}` : blocks);
    clearDiffComments(threadId);
    showToast(
      `${comments.length} ${comments.length === 1 ? "comment" : "comments"} added to the draft`,
    );
  };
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: space.sm,
        padding: space.md,
        borderWidth: 1,
        borderColor: colors.line,
        borderRadius: radius.md,
        backgroundColor: colors.surface,
        ...(spaced ? { marginBottom: space.sm } : null),
      }}
    >
      <T variant="label" style={{ flexGrow: 1, flexBasis: 160 }}>
        {`${comments.length} queued ${comments.length === 1 ? "comment" : "comments"}${stale ? ` · ${stale} stale` : ""}`}
      </T>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: space.sm,
          marginStart: "auto",
        }}
      >
        <Button role="plain" size="medium" onPress={() => clearDiffComments(threadId)}>
          Clear
        </Button>
        <Button role="prominent" size="medium" onPress={send}>
          Send to composer
        </Button>
      </View>
    </View>
  );
}

// Work in the transcript, one compact line each: a verb and its target in mono ("Ran cargo test",
// "Edited src/…/Transcript.tsx"). Tool calls and runtime tasks share the anatomy (ux-thread S5):
// a 14 pt glyph, `footnote` verb, `code` target on one line (paths cut in the middle, commands at
// the end). Opened, a call shows what it did (the command and its output, the edit as a diff),
// with the raw input one more tap away. Running processes never list here one by one: they
// collapse into a single "3 processes running" row that opens the Agents sheet.
import * as Clipboard from "expo-clipboard";
import { toolPreview, rawToolOutput } from "../../../../packages/koko-client/src/toolPreview";
import { ToolPreview } from "./ToolPreview";
import { previewText, previewTitle } from "../../../../packages/koko-client/src/toolPreviewDisplay";
import { router } from "expo-router";
import { memo, useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { displayCommand } from "../../../../packages/koko-client/src/displayCommand";
import { commandOf } from "../../../../packages/koko-client/src/signIn";
import { assetPath, imageSource as readImageKind } from "../../../../packages/koko-client/src/responseImages";
import { fileBaseName } from "../../../../packages/koko-client/src/mediaTypes";
import { agentImageSource, agentImageThumbnailSource, type RequestSource } from "../state/machineRequests";
import { readPreviewModel } from "../state/readPreview";
import { AuthedImage } from "../ui/AuthedImage";
import { signInRequestMessage, type LoginRecipe } from "../../../../packages/koko-client/src/loginRecipes";
import { browserTool, browserToolLabel } from "../../../../packages/koko-client/src/browserTools";
import { toolLine, unwrapShellCommand } from "../../../../packages/koko-client/src/toolActivity";
import { runtimeTaskStatusWord } from "../../../../packages/koko-client/src/statusWords";
import { childEndedAt, childStartedAt, findDelegationChild, launchCounts, launchGroupTitle, launchState, type ChildPhase } from "../../../../packages/koko-client/src/delegations";
import { delegateTitle, orchestrationTool, parseDelegateInput, parseDelegateResult, parseSendInput, parseSendResult, sendStateWord, type DelegateResult } from "../../../../packages/koko-client/src/orchestrationTools";
import { findSubagentFor, subagentGroupTitle } from "../../../../packages/koko-client/src/subagents";
import { purposeLabel } from "../../../../packages/koko-client/src/delegations";
import { sendFollowUp } from "../state/followUp";
import { count } from "../state/format";
import type { JsonValue, RuntimeTask, Thread } from "../state/protocol";
import { useRemoteRecord, useRemoteRecords } from "../state/remoteDelegations";
import { errorText, getState, rpc, useListedThread } from "../state/runtime";
import { settledDuration } from "../state/tasksModel";
import { useLoadedChildThreads } from "./ChildThreads";
import { runtimeStatus } from "../state/status";
import type { Block } from "../state/transcript";
import { Code, CodeBody } from "../ui/Markdown";
import { toolDiff, toolLineCounts } from "./toolDiff";
import { Button, Icon, IconButton, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { showToast } from "../ui/Toast";
import { radius, space, useTheme } from "../ui/theme";
import { openAgents } from "./AgentsSheet";
import { CSS_EASE_OUT } from "../components/liquid/motion";
import { Lightbox } from "./Lightbox";
import { ReadFiles, threadImagePreviewSource } from "./ReadPreview";

type ToolBlock = Extract<Block, { kind: "tool" }>;

/** Lines a body shows before it is cut; commands keep their tail, where the result is. */
const MAX_LINES = 80;
const resultAction = { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: space.xs } as const;
const tail = (text: string) => {
  const lines = text.replace(/\s+$/, "").split("\n");
  return lines.length > MAX_LINES
    ? { text: lines.slice(-MAX_LINES).join("\n"), cut: lines.length - MAX_LINES }
    : { text: lines.join("\n"), cut: 0 };
};
const head = (text: string) => {
  const lines = text.split("\n");
  return lines.length > MAX_LINES
    ? { text: lines.slice(0, MAX_LINES).join("\n"), cut: lines.length - MAX_LINES }
    : { text, cut: 0 };
};

/** What a row names: the cleaned command, else the activity's own target. */
export function workTarget(call: ToolBlock["call"], complete: boolean, output: JsonValue = null, isError = false) {
  const activity = toolLine(call, complete);
  // What a browser step pressed or opened is in its answer, and the whole sentence reads as one.
  if (browserTool(call.name)) return { activity: { ...activity, verb: browserToolLabel(call, output, complete, isError) }, target: "", path: false };
  const command = activity.kind === "command" ? commandOf(call.input) || activity.detail : "";
  return {
    activity,
    target: command ? displayCommand(command, { max: 240 }).text : activity.detail,
    path: activity.kind === "read" || activity.kind === "edit" || activity.kind === "write" || activity.kind === "delete" || activity.kind === "move" || activity.kind === "list",
  };
}

/** The shared line: glyph, verb, mono target, trailing meta and chevron. */
function WorkLine({
  glyph,
  verb,
  target,
  mono = true,
  path = false,
  meta,
  metaTone = "muted",
  chevron,
  label,
  expanded,
  onPress,
}: {
  glyph: ReactNode;
  verb: string;
  target: string;
  mono?: boolean;
  path?: boolean;
  meta?: string;
  metaTone?: "muted" | "negative" | "secondary";
  chevron?: "down" | "right";
  label: string;
  expanded?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      expanded={expanded}
      onPress={onPress}
      feedback="highlight"
      hitSlop={{ top: 6, bottom: 6 }}
      style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32, borderRadius: 8, paddingHorizontal: space.xs, marginHorizontal: -space.xs }}
    >
      <View style={{ width: 14, alignItems: "center" }}>{glyph}</View>
      <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }} numberOfLines={1}>
        {verb}
      </T>
      {!!target && (
        <T
          variant={mono ? "code" : "footnote"}
          tone="secondary"
          numberOfLines={1}
          ellipsizeMode={path ? "middle" : "tail"}
          style={{ flex: 1, flexShrink: 1 }}
        >
          {target}
        </T>
      )}
      {!target && <View style={{ flex: 1 }} />}
      {!!meta && (
        <T variant="footnote" tone={metaTone} style={{ fontVariant: ["tabular-nums"] }} numberOfLines={1}>
          {meta}
        </T>
      )}
      {chevron && (
        <Icon
          name={chevron === "right" ? "chevron.right" : expanded ? "chevron.up" : "chevron.down"}
          size={12}
          color={colors.muted}
        />
      )}
    </Tap>
  );
}

function CutNote({ cut, where }: { cut: number; where: "start" | "end" }) {
  if (!cut) return null;
  return (
    <T variant="footnote" tone="muted">
      {where === "start" ? `${count(cut, "earlier line")} not shown` : `${count(cut, "more line")} not shown`}
    </T>
  );
}

/** One tool call. Opened: the command and its output, or the edit as a diff; the raw input behind "Show input". */
export const ToolWorkRow = memo(function ToolWorkRow({
  block,
  threadId,
  signIn,
  expanded,
  onToggle,
}: {
  block: ToolBlock;
  threadId: string;
  signIn?: LoginRecipe;
  expanded: boolean;
  onToggle: (open: boolean) => void;
}) {
  const { colors } = useTheme();
  const { activity, target, path } = workTarget(block.call, block.complete, block.output, block.isError);
  const [input, setInput] = useState(false);
  const [raw, setRaw] = useState(false);
  const [full, setFull] = useState(false);
  const [page, setPage] = useState(1);
  const [viewedImage, setViewedImage] = useState<{
    full: RequestSource | { uri: string };
    thumb?: RequestSource | { uri: string };
    label: string;
  } | null>(null);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const [fetched, setFetched] = useState<{ output: JsonValue; stream: string } | null>(null);
  const [loadError, setLoadError] = useState("");
  const [asked, setAsked] = useState(false);
  const deferred = block.complete && (block.outputOmitted || block.streamOmitted);
  useEffect(() => {
    if (!expanded || !deferred || fetched) return;
    let alive = true;
    rpc("threads.tool_output", { thread_id: threadId, tool_call_id: block.call.id, include_tool_stream: true })
      .then((result) => {
        if (alive) setFetched({ output: result.output, stream: result.stream ?? "" });
      })
      .catch((e) => {
        if (alive) setLoadError(errorText(e, "load the output"));
      });
    return () => {
      alive = false;
    };
  }, [expanded, deferred, fetched, threadId, block.call.id]);
  const result = fetched ?? block;
  const ready = expanded && (!deferred || !!fetched);
  const succeeded = block.complete && !block.isError && !block.resultUnknown;
  const counts = succeeded ? toolLineCounts(block.call, result.output, activity.kind) : null;
  const diff = ready && succeeded
    ? toolDiff(activity.kind, block.call.input, result.output)
    : null;
  const preview = ready && !diff ? toolPreview(block.call, result.output, result.stream, block.isError, block.complete) : null;
  const read = ready
    ? readPreviewModel({
        call: block.call,
        output: result.output,
        preview,
        activity: activity.kind,
        complete: block.complete,
        isError: block.isError,
      })
    : null;
  const images = read?.images ?? [];
  const imagePath = read?.imagePath;
  const shownImages = images.length
    ? images
    : imagePath
      ? [{ source: imagePath, label: fileBaseName(imagePath) }]
      : [];
  const command = preview?.kind === "command" ? unwrapShellCommand(preview.command) : activity.kind === "command" ? unwrapShellCommand(commandOf(block.call.input)) : "";
  const output = preview?.kind === "text" ? (read ? read.text : preview.text) : "";
  const showDiff = !raw && (!!diff || (preview?.kind === "text" && preview.format === "diff"));
  const rawText = ready && raw ? rawToolOutput(result.output, result.stream) : "";
  const displayed = () =>
    raw ? rawText : diff ?? (preview?.kind === "text" && read ? read.text : preview ? previewText(preview) : output);
  const detail = full ? displayed() : "";
  const pageSize = 12000;
  const status = block.resultUnknown ? "result unknown" : block.isError ? "failed" : block.complete ? "done" : "running";
  return (
    <View>
      <WorkLine
        glyph={
          block.resultUnknown ? (
            <Icon name="exclamationmark.triangle" size={13} color={colors.warning} />
          ) : block.isError ? (
            <Icon name="xmark.circle.fill" size={13} color={colors.negative} />
          ) : block.complete ? (
            <Icon name="checkmark.circle.fill" size={13} color={colors.muted} />
          ) : (
            <StatusGlyph phase="working" size={14} animated />
          )
        }
        verb={activity.verb}
        target={target}
        mono={activity.mono}
        path={path}
        meta={block.resultUnknown ? "Result unknown" : counts ? `+${counts.additions} −${counts.deletions}` : block.isError ? "Failed" : undefined}
        metaTone={block.isError && !block.resultUnknown ? "negative" : "muted"}
        chevron="down"
        label={`${activity.verb} ${target}, ${status}. ${expanded ? "Hide" : "Show"} details`}
        expanded={expanded}
        onPress={() => onToggle(!expanded)}
      />
      {signIn && (
        <View style={{ paddingStart: 22, paddingVertical: space.xs, alignItems: "flex-start" }}>
          <Button
            size="medium"
            icon="key"
            disabled={asked}
            onPress={() => {
              setAsked(true);
              void sendFollowUp(threadId, signInRequestMessage(signIn))
                .then(() => showToast(`Asked to sign in to ${signIn.service}`))
                .catch((e) => {
                  setAsked(false);
                  showToast(errorText(e, "ask for sign-in"));
                });
            }}
          >
            {`Sign in to ${signIn.service}`}
          </Button>
        </View>
      )}
      {expanded && (
        <Animated.View entering={FadeIn.duration(160)} style={{ paddingStart: 22, paddingTop: space.xs, paddingBottom: space.sm, gap: space.sm }}>
          {shownImages.map((image, index) => {
            const kind = readImageKind(image.source)?.kind;
            if (kind !== "inline" && kind !== "asset" && kind !== "local") {
              return (
                <T key={`${image.source}:${index}`} variant="footnote" tone="muted">
                  {`Image preview unavailable · ${image.label}`}
                </T>
              );
            }
            const inline = kind === "inline";
            const full = inline ? { uri: image.source } : agentImageSource(threadId, image.source);
            const asset = inline ? null : assetPath(image.source);
            const thumb = inline
              ? full
              : asset
                ? (agentImageThumbnailSource(threadId, image.source) ?? full)
                : (threadImagePreviewSource(threadId, image.source) ?? full);
            if (!full || !thumb || failedImages[image.source]) {
              return (
                <T key={`${image.source}:${index}`} variant="footnote" tone="muted">
                  {`Image preview unavailable · ${image.label}`}
                </T>
              );
            }
            return (
              <Tap
                key={`${image.source}:${index}`}
                label={`Open ${image.label}`}
                onPress={() => setViewedImage({ full, thumb: inline ? undefined : thumb, label: image.label })}
              >
                <AuthedImage
                  source={thumb}
                  fallbackSource={full.uri !== thumb.uri ? full : undefined}
                  accessibilityLabel={image.label}
                  onError={() => setFailedImages((current) => ({ ...current, [image.source]: true }))}
                  style={{ width: "100%", height: 200, borderRadius: radius.md, backgroundColor: colors.card }}
                  resizeMode="contain"
                />
              </Tap>
            );
          })}
          {viewedImage && (
            <Lightbox
              source={viewedImage.full}
              thumbnailSource={viewedImage.thumb}
              label={viewedImage.label}
              onClose={() => setViewedImage(null)}
            />
          )}
          <View style={{ backgroundColor: colors.card, borderRadius: radius.sm, overflow: "hidden", borderWidth: 0.5, borderColor: colors.line }}>
            <View style={{ flexDirection: "row", alignItems: "center", minHeight: 44, paddingStart: space.md, borderBottomWidth: 0.5, borderColor: colors.line }}>
              <T variant="footnote" numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1, fontWeight: "600" }}>
                {raw ? "Raw output" : diff ? "Changes" : previewTitle(preview)}
              </T>
              {ready && (
                <IconButton
                  name="doc.on.doc"
                  size={16}
                  color={colors.secondary}
                  label="Copy output"
                  onPress={() => void Clipboard.setStringAsync(displayed()).then(() => showToast("Copied")).catch(() => showToast("Could not copy output"))}
                />
              )}
            </View>
            <View style={{ paddingVertical: space.md, paddingHorizontal: diff && !raw ? 0 : space.md, gap: space.sm }}>
              {!!command && !raw && !full && command !== target && <CodeBody embedded text={command} />}
              {!!read?.files.length && <ReadFiles files={read.files} threadId={threadId} />}
              {ready && full ? <>
                <CodeBody embedded text={detail.slice((page - 1) * pageSize, page * pageSize)} diff={showDiff} />
                {page > 1 && <Tap label="Previous detail page" onPress={() => setPage(page - 1)}><T tone="accent">Previous</T></Tap>}
                {detail.length > page * pageSize && <Tap label="Next detail page" onPress={() => setPage(page + 1)}><T tone="accent">Next</T></Tap>}
              </> : ready && raw ? <CodeBody embedded text={head(rawText.slice(0, pageSize)).text} /> : diff ? (
                (() => {
                  const shown = head(diff.slice(0, 12000));
                  return (
                    <>
                      <CodeBody embedded text={shown.text} diff />
                      <CutNote cut={shown.cut} where="end" />
                    </>
                  );
                })()
              ) : preview && preview.kind !== "text" ? <ToolPreview preview={preview} threadId={threadId} /> : output.trim() ? (
                (() => {
                  const fromStart = preview?.kind === "text" && preview.title && preview.format !== "terminal";
                  const shown = fromStart ? head(output.slice(0, 12000)) : tail(output.slice(-12000));
                  return (
                    <>
                      {!fromStart && <CutNote cut={shown.cut} where="start" />}
                      <CodeBody embedded text={shown.text} diff={showDiff} />
                      {!!fromStart && <CutNote cut={shown.cut} where="end" />}
                    </>
                  );
                })()
              ) : read?.binary ? null : (
                <T variant="footnote" tone="muted" style={{ paddingVertical: space.xs }}>
                  {loadError || (deferred && !fetched ? "Loading output…" : block.complete ? "No output" : "Waiting for output…")}
                </T>
              )}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.sm, borderTopWidth: 0.5, borderColor: colors.line }}>
              {ready && <>
                <Tap
                  label={raw ? "Back to preview" : "View raw"}
                  onPress={() => { setRaw(!raw); setPage(1); setFull(false); }}
                  style={resultAction}
                >
                  <T variant="footnote" tone="secondary">{raw ? "Back to preview" : "View raw"}</T>
                </Tap>
                <Tap
                  label={full ? "Show less" : "Expand detail"}
                  expanded={full}
                  onPress={() => { setFull(!full); setPage(1); }}
                  style={resultAction}
                >
                  <T variant="footnote" tone="secondary">{full ? "Show less" : "Expand"}</T>
                </Tap>
              </>}
              <Tap
                label={input ? "Hide input" : "Show input"}
                onPress={() => setInput(!input)}
                expanded={input}
                style={resultAction}
              >
                <T variant="footnote" tone="secondary">{input ? "Hide input" : "Show input"}</T>
              </Tap>
            </View>
          </View>
          {input && <Code text={rawToolOutput(block.call.input, "")} language={block.call.name} />}
        </Animated.View>
      )}
    </View>
  );
});

/** An agent task opens its own thread when the app has it; anything else opens its activity. */
function openTask(task: RuntimeTask) {
  const child = task.kind === "agent" ? findSubagentFor(getState().threads, { taskId: task.id, toolCallId: task.tool_call_id }) : undefined;
  if (child) router.push({ pathname: "/thread/[id]", params: { id: child.id } });
  else router.push({ pathname: "/tasks", params: { threadId: task.thread_id, taskId: task.id } });
}

/**
 * A delegation result too large to send with the transcript arrives omitted, and without it the row does not know
 * which child it started. The saved result is fetched once per call and kept for the session, quietly: a failed
 * fetch shows no toast, is not retried, and leaves the row usable.
 */
const delegateOutputs = new Map<string, Promise<JsonValue | null>>();
function fetchDelegateOutput(threadId: string, block: ToolBlock): Promise<JsonValue | null> {
  const key = `${threadId}:${block.call.id}`;
  let pending = delegateOutputs.get(key);
  if (!pending) {
    pending = rpc("threads.tool_output", { thread_id: threadId, tool_call_id: block.call.id })
      .then((saved) => saved.output)
      .catch(() => null);
    delegateOutputs.set(key, pending);
    while (delegateOutputs.size > 256) delegateOutputs.delete(delegateOutputs.keys().next().value!);
  }
  return pending;
}

/** The result a delegation call carried, fetching the saved one once when it arrived omitted. */
function useDelegateResult(block: ToolBlock, threadId: string): DelegateResult | null {
  const [fetched, setFetched] = useState<JsonValue | null>(null);
  const omitted = block.complete && !!block.outputOmitted;
  useEffect(() => {
    if (!omitted) return;
    let live = true;
    void fetchDelegateOutput(threadId, block).then((output) => { if (live && output != null) setFetched(output); });
    return () => { live = false; };
  }, [omitted, threadId, block]);
  return parseDelegateResult(omitted ? fetched : block.output);
}

/** "Delegated Fixer · Working": the child's own state once its thread is known. Opens the child. */
export const DelegationRow = memo(function DelegationRow({ block, threadId }: { block: ToolBlock; threadId: string }) {
  const result = useDelegateResult(block, threadId);
  // Delegated children are not in the main thread list: resolve from the child list the thread screen loaded.
  const children = useLoadedChildThreads(threadId);
  const operationId = block.isError ? null : parseDelegateInput(block.call.input).operationId;
  const listed = useListedThread(result?.threadId);
  const child = findDelegationChild(children, result, operationId) ?? listed;
  const title = child?.title || delegateTitle(block.call.input, result);
  // A child on another machine: the computer's own record says when it ended, whatever this phone's copy says.
  const record = useRemoteRecord(result?.taskId);
  const state = launchState(child, block, record, result?.status);
  const openId = child?.id ?? result?.threadId;
  const endedAt = child ? childEndedAt(child) : null;
  const duration = child && state.phase !== "working" ? settledDuration(childStartedAt(child), endedAt) : null;
  const meta = duration ? `${state.word} · ${duration}` : state.word;
  return (
    <WorkLine
      glyph={<StatusGlyph phase={state.phase} size={14} animated={state.phase === "working"} />}
      verb="Delegated"
      target={title}
      mono={false}
      meta={meta}
      metaTone={state.phase === "failed" ? "negative" : "muted"}
      chevron={openId ? "right" : undefined}
      label={`Delegated ${title}, ${meta}${openId ? ". Open the agent's thread" : ""}`}
      onPress={() => openId && router.push({ pathname: "/thread/[id]", params: { id: openId } })}
    />
  );
});

/** Title and harness of a thread outside the loaded list (another space, a
 * subagent, an archived thread), fetched once per id and kept for the session. */
type ThreadLabel = { title: string; provider: Thread["provider"]["kind"] };
const threadLabels = new Map<string, ThreadLabel | null>();
function useThreadLabel(id: string | undefined): ThreadLabel | undefined {
  const known = useListedThread(id);
  const [fetched, setFetched] = useState(() => (id ? threadLabels.get(id) ?? undefined : undefined));
  useEffect(() => {
    if (!id || known || threadLabels.has(id)) return;
    threadLabels.set(id, null);
    let live = true;
    rpc("threads.get", { thread_id: id, transcript_limit: 1, defer_tool_stream: true })
      .then(({ thread }) => {
        const label = { title: thread.title, provider: thread.provider.kind };
        threadLabels.set(id, label);
        if (live) setFetched(label);
      })
      .catch(() => threadLabels.delete(id));
    return () => {
      live = false;
    };
  }, [id, known]);
  return known ? { title: known.title, provider: known.provider.kind } : fetched;
}

/** "Sent to ✳ Reviewer · Question · Answered": a message to another thread, the
 * recipient's harness mark and what became of it. */
export const SendRow = memo(function SendRow({ block }: { block: ToolBlock }) {
  const { colors } = useTheme();
  const input = parseSendInput(block.call.input);
  const target = useThreadLabel(input.threadId);
  const word = sendStateWord(parseSendResult(block.output), block.complete, block.isError);
  const title = target?.title || "another thread";
  const verb = block.complete ? "Sent to" : "Sending to";
  return (
    <WorkLine
      glyph={
        target && !block.isError ? (
          <ProviderMark kind={target.provider} size={14} />
        ) : (
          <Icon name="paperplane" size={13} color={block.isError ? colors.negative : colors.muted} />
        )
      }
      verb={verb}
      target={`${title} · ${purposeLabel(input.purpose)}`}
      mono={false}
      meta={word}
      metaTone={block.isError ? "negative" : "muted"}
      chevron={input.threadId ? "right" : undefined}
      label={`${verb} ${title}, ${purposeLabel(input.purpose)}, ${word}${input.threadId ? ". Open that thread" : ""}`}
      onPress={() => input.threadId && router.push({ pathname: "/thread/[id]", params: { id: input.threadId } })}
    />
  );
});

/** Delegation tools that read as their own rows; null for every other call. */
export function orchestrationRowFor(block: ToolBlock, threadId: string) {
  const tool = orchestrationTool(block.call.name);
  if (tool === "agent_delegate") return <DelegationRow block={block} threadId={threadId} />;
  if (tool === "thread_send") return <SendRow block={block} />;
  return null;
}

/** "3 subagents · 2 working": every agent a turn started, as one disclosure. */
export const AgentsGroupRow = memo(function AgentsGroupRow({
  launches,
  threadId,
  expanded,
  onPress,
}: {
  launches: Block[];
  threadId: string;
  expanded: boolean;
  onPress: () => void;
}) {
  // Same rule as the rows under it: the child list the thread screen loaded, and a saved result fetched once
  // per call when it arrived omitted, so the count cannot say working over rows that say done.
  const children = useLoadedChildThreads(threadId);
  const records = useRemoteRecords();
  const [fetched, setFetched] = useState<ReadonlyMap<string, JsonValue>>(() => new Map());
  useEffect(() => {
    let live = true;
    for (const block of launches) {
      if (block.kind !== "tool" || !block.complete || !block.outputOmitted) continue;
      void fetchDelegateOutput(threadId, block).then((output) => {
        if (!live || output == null) return;
        setFetched((current) => current.get(block.call.id) === output ? current : new Map(current).set(block.call.id, output));
      });
    }
    return () => { live = false; };
  }, [launches, threadId]);
  const phases: ChildPhase[] = launches.map((block) => {
    if (block.kind === "runtime_task") {
      const phase = runtimeStatus(block.task.status).phase;
      return phase === "queued" ? "working" : (phase as ChildPhase);
    }
    if (block.kind === "tool") {
      const result = parseDelegateResult(block.outputOmitted ? fetched.get(block.call.id) : block.output);
      const operationId = block.isError ? null : parseDelegateInput(block.call.input).operationId;
      const child = findDelegationChild(children, result, operationId);
      return launchState(child, block, result ? records.get(result.taskId) : undefined, result?.status).phase;
    }
    return "done";
  });
  const counts = launchCounts(phases);
  const delegated = launches.every((block) => block.kind === "tool");
  const subagents = launches.every((block) => block.kind === "runtime_task");
  const title = delegated ? launchGroupTitle(launches.length) : subagents ? subagentGroupTitle(launches.length) : count(launches.length, "agent");
  const parts = [
    counts.working ? `${counts.working} working` : null,
    counts.failed ? `${counts.failed} failed` : null,
    counts.done && (counts.working || counts.failed) ? `${counts.done} done` : null,
  ].filter(Boolean);
  return (
    <WorkSummaryRow label={parts.length ? `${title} · ${parts.join(" · ")}` : title} failed={null} expanded={expanded} onPress={onPress} />
  );
});

/** A runtime task as one work line: "Ran npm test", its status when it did not simply finish. */
export const TaskWorkRow = memo(function TaskWorkRow({ task }: { task: RuntimeTask }) {
  const info = runtimeStatus(task.status);
  const command = displayCommand(task.title, { max: 240 }).text;
  const agent = task.kind === "agent";
  const verb = agent ? "Agent" : task.kind === "monitor" ? (info.active ? "Watching" : "Watched") : info.active ? "Running" : "Ran";
  const word = runtimeTaskStatusWord(task.status, task.backgrounded) ?? info.word;
  return (
    <WorkLine
      glyph={<StatusGlyph phase={info.phase} size={14} animated={info.active} />}
      verb={verb}
      target={command}
      mono={!agent}
      meta={info.phase === "done" ? undefined : word}
      metaTone={info.phase === "failed" ? "negative" : "muted"}
      chevron="right"
      label={`${verb} ${command}, ${word}. Open activity`}
      onPress={() => openTask(task)}
    />
  );
});

/** Every process still running in a turn, as one row that opens the Agents sheet. */
export const ProcessesRow = memo(function ProcessesRow({
  threadId,
  tasks,
}: {
  threadId: string;
  tasks: RuntimeTask[];
}) {
  const only = tasks.length === 1 ? tasks[0]! : null;
  const title = only
    ? displayCommand(only.title, { max: 160 }).text
    : count(tasks.length, "process", "processes") + " running";
  const label = only ? `${only.kind === "monitor" ? "Watching" : "Running"} ${title}` : title;
  return (
    <WorkLine
      glyph={<StatusGlyph phase="working" size={14} animated />}
      verb={only ? (only.kind === "monitor" ? "Watching" : "Running") : title}
      target={only ? title : ""}
      meta={only && only.backgrounded ? "In background" : undefined}
      chevron="right"
      label={`${label}. Open processes`}
      onPress={() => openAgents(threadId, "processes")}
    />
  );
});

/** The disclosure over a turn's folded work: "12 steps · 3m 43s", or a live run's summary. */
export const WorkSummaryRow = memo(function WorkSummaryRow({
  label,
  failed,
  unknown = null,
  expanded,
  onPress,
}: {
  label: string;
  failed: string | null;
  unknown?: string | null;
  expanded: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={`${expanded ? "Hide" : "Show"} steps. ${label}${failed ? `, ${failed}` : ""}${unknown ? `, ${unknown}` : ""}`}
      expanded={expanded}
      onPress={onPress}
      feedback="highlight"
      style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36, borderRadius: 8, paddingHorizontal: space.xs, marginHorizontal: -space.xs }}
    >
      <T variant="footnote" tone="secondary" style={{ fontWeight: "500", flexShrink: 1 }} numberOfLines={1}>
        {label}
      </T>
      {!!failed && (
        <T variant="footnote" tone="negative" numberOfLines={1}>
          {failed}
        </T>
      )}
      {!!unknown && (
        <T variant="footnote" tone="secondary" numberOfLines={1}>
          {unknown}
        </T>
      )}
      <Animated.View
        style={{
          transform: [{ rotate: expanded ? "90deg" : "0deg" }],
          transitionProperty: "transform",
          transitionDuration: 180,
          transitionTimingFunction: CSS_EASE_OUT,
        }}
      >
        <Icon name="chevron.right" size={12} color={colors.muted} />
      </Animated.View>
      <View style={{ flex: 1 }} />
    </Tap>
  );
});

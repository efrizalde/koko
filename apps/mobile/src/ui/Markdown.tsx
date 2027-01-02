import { Working } from "./Working";
import { ReplyLinkIcon } from "./ReplyLinkIcon";
import * as Clipboard from "expo-clipboard";
import { createContext, memo, useContext, useMemo, useState, type ReactNode } from "react";
import { router } from "expo-router";
import { chatLink, kokoLinkRefusal, kokoRef, splitKokoRefs, type KokoRef } from "../../../../packages/koko-client/src/chatLinks";
import { ChatFileContext } from "../state/chatFileContext";
import { FindText } from "./FindHighlight";
import { Alert, confirm } from "./Alert";
import { isMultiLineCommand } from "../../../../packages/koko-client/src/shellCode";
import { errorText } from "../state/runtime";
import { runInTerminal } from "../state/runInTerminal";
import { Linking, ScrollView, Text, View, type ViewStyle } from "react-native";
import { threadImageSource } from "../state/machineRequests";
import { Lightbox } from "../features/Lightbox";
import { Icon, IconButton, T, Tap, styles } from "./primitives";
import {
  fenceRunText,
  IMAGE_TALLEST_ASPECT,
  imageFrameSize,
  imagePlaceholderText,
  isRemoteImage,
  localImagePath,
  splitImages,
  streamingTail,
  tableCells,
  tableColumnWidths,
  type MarkdownImage,
} from "./markdownModel";
import { MONO, radius, space, useMathEnabled, useTextScale, useTheme } from "./theme";
import { hasMath, rewriteInlineMath, splitMath, texToUnicode } from "../../../../packages/koko-client/src/mathText";
import { Segmented } from "./Segmented";
import { scaleFont, scaleLine } from "./textScale";
import { MermaidBlock } from "./Mermaid";
import { MathView } from "./MathView";
import { SvgBlock } from "./Svg";
import { isSvgLanguage } from "../../../../packages/koko-client/src/svgFence";
import { taskLinkId } from "../state/tasksModel";
import { TaskRef } from "./TaskRef";
import { NoteRef } from "./NoteRef";
import { AuthedImage } from "./AuthedImage";
import { diffRuns, isDiffLanguage } from "../../../../packages/koko-client/src/diffFence";
import { useDiffDisplay } from "../state/diffDisplay";
import { useForegroundNow } from "./useForegroundNow";
import { diffPaletteColors, hideWhitespaceOnlyPatch, whitespaceHiddenLabel } from "../state/diffDisplayModel";
import { splitTables, tableCopyPayload, type TableCopyFormat } from "../../../../packages/koko-client/src/tableCopy";
import { MenuButton } from "./ActionMenu";
import {
  ALERT_LABELS,
  linkifyBareUrls,
  repairTables,
  resolveWikiLinks,
  splitAlerts,
  wikiKey,
  type AlertKind,
} from "../../../../packages/koko-client/src/mdDialects";
import { requestPinJump, threadLinkSeq } from "../state/pinsModel";
import { useNotes } from "../state/notes";
import { useTasks } from "../state/tasks";
import { showToast } from "./Toast";
import { seedComposerText } from "../state/draft";
import { promptLinkRouteParams } from "../state/promptLinkModel";
import { failedToast } from "./failedToast";
import { openMarkdownLink } from "./markdownLinkOpen";
import { copyWithFeedback } from "./copyFeedback";
import { majorityDirection } from "../../../../packages/koko-client/src/textDirection";
import { findFileLinkDiff } from "../features/fileLinkDiff";
import { haptics } from "./haptics";

/**
 * A block of prose follows most of its own words: mostly Arabic or Hebrew
 * prose reads right to left inside its own box, even when it opens with an
 * English term. Left-to-right and undecided prose gets no style, so it
 * renders exactly as before. The box around it never flips.
 */
function proseDirection(text: string) {
  return majorityDirection(text) === "rtl"
    ? { writingDirection: "rtl" as const, textAlign: "right" as const }
    : null;
}

export function openLink(url: string) {
  void openMarkdownLink(url, (target) => Linking.openURL(target), (error, retry) =>
    failedToast(error, "open the link", { retry }),
  );
}

/** Copy a block, saying so, the way the table copy below already does. */
function copyBlock(text: string, action: string) {
  void copyWithFeedback(
    () => Clipboard.setStringAsync(text),
    showToast,
    (error, retry) => failedToast(error, action, { retry }),
  );
}
/** In a chat message a task reference also reads its title and notices when it is deleted. */
const ChatRefs = createContext(false);

function RefChip({ reference, label, checklist }: { reference: KokoRef; label: string; checklist?: boolean }) {
  const chat = useContext(ChatRefs);
  return reference.target === "task" ? (
    <TaskRef id={reference.id} label={label} checklist={checklist} chat={chat} />
  ) : (
    <NoteRef id={reference.id} label={label} />
  );
}
/** Plain text, with any bare `koko://note|task/<id>` in it drawn as a reference. */
function RefText({ text, checklist }: { text: string; checklist?: boolean }) {
  if (!(text.includes("koko://") || text.includes("koko://"))) return <FindText text={text} />;
  return (
    <>
      {splitKokoRefs(text).map((part, i): ReactNode =>
        "ref" in part ? (
          <RefChip key={i} reference={part.ref} label={part.text} checklist={checklist} />
        ) : (
          <FindText key={i} text={part.text} />
        ),
      )}
    </>
  );
}
function Inline({ text: rawText, checklist }: { text: string; checklist?: boolean }) {
  // No native autolinker here: bare URLs become links, CJK punctuation excluded (#55).
  const linked = linkifyBareUrls(rawText, { all: true });
  const { colors } = useTheme();
  const { textScale } = useTextScale();
  const mathOn = useMathEnabled();
  const fileContext = useContext(ChatFileContext);
  // Inline formulas read as Unicode math in a code span (#75), the desktop's
  // reading; the currency guard and code-span exemption live in the rewrite.
  const text = mathOn ? rewriteInlineMath(linked) : linked;
  return (
    <>
      {text
        .split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*]+\*)/g)
        .map((part, i) => {
          if (part.startsWith("**") && part.endsWith("**"))
            return (
              <Text key={i} style={{ fontWeight: "600" }}>
                {<Inline text={part.slice(2, -2)} checklist={checklist} />}
              </Text>
            );
          const codeRef =
            part.startsWith("`") && part.endsWith("`")
              ? kokoRef(part.slice(1, -1))
              : null;
          if (codeRef)
            return (
              <RefChip
                key={i}
                reference={codeRef}
                label=""
                checklist={checklist}
              />
            );
          if (part.startsWith("`") && part.endsWith("`"))
            return (
              <Text
                key={i}
                style={{
                  fontFamily: MONO,
                  // 0.88 em of the 17 pt reading text, on the code fill; nested text cannot pad, so thin spaces do.
                  fontSize: scaleFont(15, textScale),
                  backgroundColor: colors.code,
                  color: colors.ink,
                  writingDirection: "ltr",
                }}
              >
                {"\u2009"}<FindText text={part.slice(1, -1)} />{"\u2009"}
              </Text>
            );
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
          const linked = link ? kokoRef(link[2]!) : null;
          const taskId = link ? taskLinkId(link[2]!) : null;
          if (link && (linked || taskId))
            return (
              <RefChip
                key={i}
                reference={linked ?? { target: "task", id: taskId! }}
                label={link[1]!}
                checklist={checklist}
              />
            );
          const linkTarget = link ? chatLink(link[2]!, fileContext?.basePath) : null;
          if (link)
            return (
              <Text
                key={i}
                accessibilityRole="link"
                accessibilityHint={fileContext && linkTarget?.kind === "file" ? "Long-press for more actions" : undefined}
                onLongPress={fileContext && linkTarget?.kind === "file" ? () => {
                  const target = linkTarget;
                  haptics.menu();
                  const openFile = () => router.push({
                    pathname: "/file",
                    params: { threadId: fileContext.threadId, projectId: fileContext.projectId, path: target.path, scope: fileContext.scope ?? "thread", ...(target.line ? { line: String(target.line) } : {}) },
                  });
                  // Open diff joins the menu only when a turn changed this
                  // file; an unchanged file keeps the plain open it has today.
                  void findFileLinkDiff(fileContext.threadId, target.path).then((diff) => {
                    Alert.alert(link[1]!, target.path, [
                      ...(diff ? [{
                        text: "Open diff",
                        onPress: () => router.push({
                          pathname: "/workspace",
                          params: { threadId: fileContext.threadId, projectId: fileContext.projectId, tab: "Changes", diffTurnId: diff.turnId, diffPath: diff.path },
                        }),
                      }] : []),
                      { text: "Open file", onPress: openFile },
                      { text: "Cancel", style: "cancel" as const },
                    ]);
                  });
                } : undefined}
                onPress={() => {
                  const target = chatLink(link[2]!, fileContext?.basePath);
                  if (target.kind === "external") openLink(target.url);
                  else if (target.kind === "file" && fileContext) router.push({
                    pathname: "/file",
                    params: { threadId: fileContext.threadId, projectId: fileContext.projectId, path: target.path, scope: fileContext.scope ?? "thread", ...(target.line ? { line: String(target.line) } : {}) },
                  });
                  // The prompt route owns repo, provider, and toast handling,
                  // so a tapped link lands exactly like one opened from
                  // outside the app. It only prefills, never sends.
                  else if (target.kind === "prompt")
                    router.push({ pathname: "/prompt", params: promptLinkRouteParams(link[2]!) });
                  else if (target.kind === "thread") {
                    // Seed before navigating, so the thread opens with the prompt already in its draft.
                    // Seeding prepends, so words already drafted there stay. Nothing sends.
                    if (target.text) seedComposerText(target.threadId, target.text);
                    if (target.removedInvisible) showToast(`Removed ${target.removedInvisible} invisible character${target.removedInvisible === 1 ? "" : "s"} from the shared prompt.`);
                    // A saved excerpt's From link names its message: land on it,
                    // paging older history in the same way a pin jump does (#312).
                    const seq = threadLinkSeq(link[2]!);
                    if (seq) requestPinJump(target.threadId, { seq });
                    router.push({ pathname: "/thread/[id]", params: { id: target.threadId } });
                  }
                  else if (target.kind !== "anchor") Alert.alert("Unable to open link", target.kind === "file" ? "Open this file from its conversation." : target.kind === "unsupported" && target.host ? kokoLinkRefusal(target.host) : "This link cannot be opened.");
                }}
                style={{
                  textDecorationLine: "underline",
                  color: colors.accent,
                }}
              >
                <ReplyLinkIcon key={link[2]} href={link[2]!} />{String.fromCharCode(0x2009)}<FindText text={link[1]!} />
              </Text>
            );
          if (part.startsWith("*") && part.endsWith("*"))
            return (
              <Text key={i} style={{ fontStyle: "italic" }}>
                <FindText text={part.slice(1, -1)} />
              </Text>
            );
          return <RefText key={i} text={part} checklist={checklist} />;
        })}
    </>
  );
}
const claimTouch = () => true;
const keepTouch = () => false;
/**
 * The content of a sideways scroll inside a message. It takes the JS responder for touches that
 * start on it and keeps it, so no ancestor gets it: an answer's long-press `Pressable` (Android)
 * or the transcript list (iOS, when it scrolls under the finger). An ancestor responder blocks
 * the drag: on Android its view intercepts the moves, and on iOS the scroll view may no longer
 * cancel content touches, so it never starts. While the keyboard is up the scroll view captured
 * the touch itself, which is why sideways scrolling only worked reliably then.
 */
function ScrollContent({ style, children }: { style?: ViewStyle; children: ReactNode }) {
  return (
    <View style={style} onStartShouldSetResponder={claimTouch} onResponderTerminationRequest={keepTouch}>
      {children}
    </View>
  );
}
/**
 * A diff drawn like the desktop's diff rows (#294): removed lines on the removed tint in the removed colour, added lines
 * the same in green, hunk headers muted, context plain. Neighbouring lines of one kind share a row, so a long diff is a
 * few views; the tint runs the full width of the scroll content. Copy reads the exact source from `Code`.
 * The reader's diff display choices (#43) apply here, so every mobile diff honours them: the colorblind palette swaps
 * green/red for blue/vermillion and adds an edge bar, solid for additions and dashed for removals, so the two differ by
 * more than hue; hiding whitespace folds whitespace-only hunks away and says how many went.
 */
function DiffLines({ text }: { text: string }) {
  const { colors, dark } = useTheme();
  const { textScale } = useTextScale();
  const { diffDisplay } = useDiffDisplay();
  const filtered = useMemo(
    () => (diffDisplay.hideWhitespace ? hideWhitespaceOnlyPatch(text) : null),
    [text, diffDisplay.hideWhitespace],
  );
  const shown = filtered?.text ?? text;
  const runs = useMemo(() => diffRuns(shown), [shown]);
  const palette = diffPaletteColors(diffDisplay.palette, { add: colors.positive, del: colors.negative });
  const colorblind = diffDisplay.palette === "colorblind";
  const wash = dark ? "29" : "1F";
  const ink = { add: palette.add, del: palette.del, hunk: colors.secondary, plain: colors.ink };
  const fill = { add: palette.add + wash, del: palette.del + wash, hunk: undefined, plain: undefined };
  const note = filtered
    ? filtered.whitespaceOnly
      ? "Whitespace-only changes hidden."
      : whitespaceHiddenLabel(filtered.hiddenHunks, filtered.hiddenLines)
    : null;
  return (
    <View style={{ flexGrow: 1 }}>
      {runs.map((run, i) =>
        shown.trim() ? (
          <View
            key={i}
            style={{
              paddingHorizontal: 16,
              flexGrow: 1,
              backgroundColor: fill[run.kind],
              ...(colorblind && (run.kind === "add" || run.kind === "del")
                ? {
                    borderStartWidth: 3,
                    borderStartColor: ink[run.kind],
                    borderStyle: run.kind === "del" ? ("dashed" as const) : ("solid" as const),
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
                color: ink[run.kind],
              }}
            >
              {run.text ? <FindText text={run.text} /> : " "}
            </Text>
          </View>
        ) : null,
      )}
      {note ? (
        <View style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
          <T variant="footnote" tone="muted">
            {note}
          </T>
        </View>
      ) : null}
    </View>
  );
}
/** A tool result supplies its own header and copy action. */
export function CodeBody({ text, diff = false, embedded = false }: { text: string; diff?: boolean; embedded?: boolean }) {
  const { colors } = useTheme();
  const { textScale } = useTextScale();
  const codeStyle = {
    fontFamily: MONO,
    fontSize: scaleFont(13, textScale),
    lineHeight: scaleLine(21, textScale),
    color: colors.ink,
  };
  return (
    <ScrollView
      horizontal
      contentContainerStyle={{
        paddingBottom: embedded ? 0 : 18,
        ...(diff ? { flexGrow: 1 } : { paddingHorizontal: embedded ? 0 : 16 }),
      }}
    >
      <ScrollContent style={diff ? { flexGrow: 1 } : undefined}>
        {diff ? (
          <DiffLines text={text} />
        ) : (
          <Text selectable style={codeStyle}>
            <FindText text={text} />
          </Text>
        )}
      </ScrollContent>
    </ScrollView>
  );
}

export const Code = memo(function Code({
  text,
  language = "",
  diff = false,
  runText,
}: {
  text: string;
  language?: string;
  diff?: boolean;
  /** The exact fence body when this block may run in the thread's terminal (#254). */
  runText?: string;
}) {
  const { colors } = useTheme();
  const chatFile = useContext(ChatFileContext);
  const threadId = chatFile?.threadId;
  const [running, setRunning] = useState(false);
  const run = () => {
    if (!threadId || !runText || running) return;
    const start = () => {
      setRunning(true);
      void runInTerminal(threadId, runText)
        .catch((e) => Alert.alert("Could not run the command", errorText(e, "run the command")))
        .finally(() => setRunning(false));
    };
    // A multi-line block asks first, showing the exact text; a single line runs on the tap.
    if (isMultiLineCommand(runText)) {
      confirm({
        title: "Run in terminal?",
        message: `${runText.replace(/\n+$/, "")}\n\nRuns in this thread's terminal, in its folder.`,
        confirm: "Run",
        destructive: false,
        onConfirm: start,
      });
    } else start();
  };
  return (
    <View
      style={{
        backgroundColor: colors.code,
        borderRadius: radius.md,
        borderCurve: "continuous",
        overflow: "hidden",
      }}
    >
      <View style={[styles.spread, { paddingStart: 15, paddingEnd: 4 }]}>
        <T variant="footnote" tone="secondary">
          {language || (diff ? "Changes" : "Code")}
        </T>
        {runText && threadId ? (
          <IconButton
            name="play.fill"
            label="Run in terminal"
            disabled={running}
            onPress={run}
          />
        ) : null}
        <IconButton
          name="doc.on.doc"
          label="Copy code"
          onPress={() => copyBlock(text, "copy the code")}
        />
      </View>
      <CodeBody text={text} diff={diff} />
    </View>
  );
});
/**
 * A display formula (`$$...$$`, `\[...\]`, or a math fence, #75): the code
 * block's anatomy, a Preview/Source switch and a copy that reads the TeX
 * source as written. The preview is the formula typeset by MathJax
 * (`MathView`); while it loads, and when offline or on a TeX error, the
 * formula reads as Unicode math, or as source when it does not read that way
 * (`\begin{...}` environments).
 */
const MathBlock = memo(function MathBlock({ tex, source }: { tex: string; source: string }) {
  const { colors } = useTheme();
  const [view, setView] = useState<"preview" | "source">("preview");
  const preview = useMemo(() => {
    if (tex.includes("\\begin{")) return "";
    return tex
      .split("\n")
      .map((line) => texToUnicode(line.replace(/\\\\\s*$/, "")))
      .filter(Boolean)
      .join("\n");
  }, [tex]);
  const label = `Math formula: ${tex.length > 200 ? `${tex.slice(0, 200)}…` : tex}`;
  const frame = { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.lg };
  const reading = preview ? (
    <View accessible accessibilityLabel={label} style={frame}>
      <T variant="prose" style={{ textAlign: "center" }}>
        {preview}
      </T>
    </View>
  ) : (
    <CodeBody text={source} />
  );
  return (
    <View
      style={{
        backgroundColor: colors.code,
        borderRadius: radius.md,
        borderCurve: "continuous",
        overflow: "hidden",
      }}
    >
      <View style={[styles.spread, { paddingStart: 15, paddingEnd: 4, gap: space.sm }]}>
        <T variant="footnote" tone="secondary">
          Math
        </T>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <View style={{ width: 168 }}>
            <Segmented
              compact
              label="Formula view"
              value={view}
              onChange={setView}
              options={[
                { value: "preview", label: "Preview" },
                { value: "source", label: "Source" },
              ]}
            />
          </View>
          <IconButton
            name="doc.on.doc"
            label="Copy formula"
            onPress={() => copyBlock(source, "copy the formula")}
          />
        </View>
      </View>
      {view === "preview" ? (
        <MathView tex={tex} fallback={reading} frameStyle={frame} accessibilityLabel={label} />
      ) : (
        <CodeBody text={source} />
      )}
    </View>
  );
});
type MarkdownProps = {
  text: string;
  /** A message in a conversation: references read their title and notice deletions. */
  chat?: boolean;
  /** False while the reply still streams: its unfinished trailing line is held as plain text (#206) and its table offers no copy yet. */
  settled?: boolean;
};

export const Markdown = memo(function Markdown(props: MarkdownProps) {
  // Only a reply naming wiki targets subscribes to the notes/tasks lists (#55).
  return props.text.includes("[[") ? <WikiMarkdown {...props} /> : <MarkdownBody {...props} resolveWiki={null} />;
});

/** Wiki links resolved against the phone's notes and tasks, like the desktop transcript. */
function WikiMarkdown(props: MarkdownProps) {
  const notes = useNotes();
  const tasks = useTasks();
  const resolveWiki = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const note of notes.notes) {
      if (note.title.trim()) byKey.set(wikiKey(note.title), `koko://note/${note.id}`);
      byKey.set(wikiKey(note.id), `koko://note/${note.id}`);
    }
    for (const task of tasks.tasks) {
      if (task.title.trim() && !byKey.has(wikiKey(task.title))) byKey.set(wikiKey(task.title), `koko://task/${task.id}`);
      if (task.key && !byKey.has(wikiKey(task.key))) byKey.set(wikiKey(task.key), `koko://task/${task.id}`);
    }
    return (target: string) => byKey.get(wikiKey(target)) ?? null;
  }, [notes.notes, tasks.tasks]);
  return <MarkdownBody {...props} resolveWiki={resolveWiki} />;
}

const ALERT_COLORS: Record<AlertKind, "secondary" | "positive" | "accent" | "warning" | "negative"> = {
  note: "secondary",
  tip: "positive",
  important: "accent",
  warning: "warning",
  caution: "negative",
};

/** A GitHub-style alert as a labeled callout: the kind's text label, never color alone (#55). */
function AlertCallout({ kind, body, settled }: { kind: AlertKind; body: string; settled: boolean }) {
  const { colors } = useTheme();
  const mathOn = useMathEnabled();
  const color = colors[ALERT_COLORS[kind]];
  // Display formulas in the body typeset inside the callout, as on desktop (#75); the shared
  // splitter keeps the formula with the alert at the document level, so it is split here, on
  // the quote-stripped body. Off, the body reads exactly as before.
  const segments = mathOn && hasMath(body) ? splitMath(body) : [{ kind: "markdown" as const, text: body }];
  return (
    <View
      accessible
      accessibilityLabel={ALERT_LABELS[kind]}
      style={{ borderStartWidth: 3, borderColor: color, paddingStart: 12, paddingVertical: 2, gap: 4 }}
    >
      <T variant="label" style={{ color }}>{ALERT_LABELS[kind]}</T>
      {segments.flatMap((segment, s) =>
        segment.kind === "math"
          ? [<MathBlock key={`math:${s}`} tex={segment.tex} source={segment.source} />]
          : segment.text.split(/\n\s*\n/).filter(Boolean).map((para, i) => (
              <MarkdownParagraph key={`${s}:${i}`} para={para} settled={settled} />
            )),
      )}
    </View>
  );
}

function MarkdownBody({
  text,
  chat = false,
  settled = true,
  resolveWiki,
}: MarkdownProps & { resolveWiki: ((target: string) => string | null) | null }) {
  const mathOn = useMathEnabled();
  // While the reply streams, its unfinished trailing line waits as plain text
  // below the rich rendering (#206): completed blocks keep their layout, and
  // the held line swaps in once when its newline lands. No badge or chrome
  // marks it; the text itself is the progress.
  const tail = streamingTail(text, settled);
  // Display formulas split out first (#75), before paragraphs, so a formula
  // spanning blank lines stays one block; off, the text reads exactly as before.
  const segments = useMemo(
    () => (mathOn && hasMath(tail.rich) ? splitMath(tail.rich) : [{ kind: "markdown" as const, text: tail.rich }]),
    [tail.rich, mathOn],
  );
  const renderMarkdown = (source: string, keyPrefix: string, settledHere: boolean) => {
    const sections = source.split(/(```[\s\S]*?(?:```|$))/g);
    const visible = sections.filter(Boolean);
    return visible.flatMap((section, s) => {
      if (section.startsWith("```")) {
        const first = section.indexOf("\n");
        const language = section.slice(3, first < 0 ? undefined : first).trim();
        // A finished mermaid fence is drawn; one still streaming stays code.
        if (language === "mermaid" && first >= 0 && section.trimEnd().endsWith("```")) {
          const code = section.slice(first + 1).replace(/```\s*$/, "").trim();
          return [<MermaidBlock key={`${keyPrefix}-mermaid:${s}`} source={code} code={<Code text={code} language="mermaid" />} />];
        }
        // A finished svg fence is drawn as a picture; one still streaming stays code (#338).
        if (isSvgLanguage(language) && first >= 0 && section.trimEnd().endsWith("```")) {
          const code = section.slice(first + 1).replace(/```\s*$/, "").trim();
          return [<SvgBlock key={`${keyPrefix}-svg:${s}`} source={code} code={<Code text={code} language="svg" />} />];
        }
        return [
          <Code
            key={`${keyPrefix}-code:${s}`}
            language={language}
            diff={isDiffLanguage(language)}
            runText={fenceRunText(section) ?? undefined}
            text={
              first < 0
                ? ""
                : section
                    .slice(first + 1)
                    .replace(/```$/, "")
                    .trimEnd()
            }
          />,
        ];
      }
      // The desktop dialects (#55): repaired table delimiters, wiki links
      // against known notes/tasks (unknown ones plain text), alert callouts.
      const prepared = resolveWikiLinks(repairTables(section), resolveWiki ?? (() => null), { unknown: "plain" });
      return splitAlerts(prepared).flatMap((segment, a) => {
        if (segment.kind === "alert")
          return [<AlertCallout key={`${keyPrefix}-${s}-${a}`} kind={segment.alert} body={segment.body} settled={settledHere} />];
        const paras = segment.text
          .replace(/^(#{1,6} .+)$/gm, "\n\n$1\n\n")
          .trim()
          .split(/\n\s*\n/)
          .filter(Boolean);
        return paras.map((para, p) => (
          <MarkdownParagraph
            key={`${keyPrefix}-${s}-${a}-${p}`}
            para={para}
            settled={settledHere || s < visible.length - 1 || p < paras.length - 1}
          />
        ));
      });
    });
  };
  return (
    <ChatRefs value={chat}>
      <View style={{ gap: 10 }}>
        {segments.flatMap((segment, i) =>
          segment.kind === "math"
            ? [<MathBlock key={`math:${i}`} tex={segment.tex} source={segment.source} />]
            : renderMarkdown(segment.text, `md:${i}`, settled || i < segments.length - 1),
        )}
        {!!tail.held && (
          <T key="held" variant="prose" selectable style={proseDirection(tail.held)}>
            {tail.held}
          </T>
        )}
      </View>
    </ChatRefs>
  );
}
function imageSource(image: MarkdownImage, threadId?: string) {
  if (isRemoteImage(image.target)) return { uri: image.target };
  const path = localImagePath(image.target);
  if (!path || !threadId) return undefined;
  // The thread's own machine resolves the path against its folder and refuses protected ones.
  return threadImageSource(threadId, path);
}

/** An image in a reply: shown at the column width (narrower, leading-aligned, when tall) with its caption below; a caption card when it can't load. */
/**
 * Width/height of each image once loaded, by URI, so a remounted reply draws its
 * images at their final shape instead of jumping from the placeholder height.
 */
const imageAspects = new Map<string, number>();

/** Seconds since a picture started loading; shown once it has taken this long, so a slow link is told apart from a stuck one. */
const SLOW_LOAD_SECONDS = 3;

function MarkdownPicture({ image }: { image: MarkdownImage }) {
  const { colors } = useTheme();
  const threadId = useContext(ChatFileContext)?.threadId;
  const source = useMemo(() => imageSource(image, threadId), [image.target, threadId]);
  // Why the last load failed, as the image loader said it, and after how long; a tap on the card loads it again.
  const [failure, setFailure] = useState<{ reason: string; seconds: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [startedAt, setStartedAt] = useState(() => Date.now());
  const [loaded, setLoaded] = useState(false);
  const [aspect, setAspect] = useState(() => (source?.uri ? imageAspects.get(source.uri) : undefined));
  // The reply column's width, measured on layout: a tall image's frame is derived from it.
  const [columnWidth, setColumnWidth] = useState(0);
  const [open, setOpen] = useState(false);
  const label = imagePlaceholderText(image);
  const loading = !!source && !failure && !loaded;
  const now = useForegroundNow(loading ? 1000 : null);
  const waited = loading ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
  const retry = () => {
    setFailure(null);
    setLoaded(false);
    setStartedAt(Date.now());
    setAttempt((n) => n + 1);
  };
  if (!source || failure)
    return (
      <Tap label={`${label}. Image unavailable${failure ? ". Tap to try again" : ""}`} onPress={failure ? retry : undefined} disabled={!failure} feedback="none">
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            padding: 12,
            borderRadius: radius.md,
            borderCurve: "continuous",
            backgroundColor: colors.card,
          }}
        >
          <Icon name="photo" size={20} color={colors.secondary} />
          <View style={{ flex: 1 }}>
            <T variant="footnote">{label}</T>
            <T variant="footnote" tone="secondary">
              Image unavailable
            </T>
            {failure && (
              <T variant="footnote" tone="secondary" selectable>
                {`${failure.reason} (after ${failure.seconds}s). Tap to try again.`}
              </T>
            )}
          </View>
        </View>
      </Tap>
    );
  const frame = imageFrameSize(aspect, columnWidth);
  return (
    <View style={{ gap: 6 }} onLayout={({ nativeEvent }) => setColumnWidth(nativeEvent.layout.width)}>
      <Tap label={`${label}. Open full screen`} onPress={() => setOpen(true)} feedback="none" style={frame ? { alignSelf: "flex-start" } : undefined}>
        <AuthedImage
          key={attempt}
          source={source}
          accessibilityIgnoresInvertColors
          onError={({ nativeEvent }) =>
            setFailure({
              reason: String((nativeEvent as { error?: unknown }).error ?? "").trim() || "The image did not load",
              seconds: Math.round((Date.now() - startedAt) / 100) / 10,
            })
          }
          onLoad={({ nativeEvent: { source: loadedSource } }) => {
            setLoaded(true);
            if (!source?.uri || !loadedSource?.width || !loadedSource?.height) return;
            const next = loadedSource.width / loadedSource.height;
            imageAspects.set(source.uri, next);
            setAspect(next);
          }}
          // Until the size is known the frame is a fixed-height placeholder; then it takes the image's
          // shape: full column width, or narrower at the height cap for a tall image, at the leading edge.
          // Before the column is measured, the capped aspect stands in for one layout pass.
          style={[
            { borderRadius: 14 },
            frame
              ? { width: frame.width, height: frame.height }
              : aspect
                ? { width: "100%", aspectRatio: Math.max(IMAGE_TALLEST_ASPECT, aspect) }
                : { width: "100%", height: 240, backgroundColor: colors.card },
          ]}
          resizeMode="contain"
        />
        {loading && waited >= SLOW_LOAD_SECONDS && (
          <View pointerEvents="none" style={{ position: "absolute", left: 12, bottom: 10 }}>
            <Working label={`Loading… ${waited}s`} />
          </View>
        )}
      </Tap>
      {!!image.alt && (
        <T variant="footnote" tone="secondary">
          {image.alt}
        </T>
      )}
      {open && <Lightbox source={source} label={label} onClose={() => setOpen(false)} />}
    </View>
  );
}
// Completed paragraphs retain native text, selection and table scroll state while
// the current paragraph grows. Only its changed string crosses this memo boundary.
const MarkdownParagraph = memo(function MarkdownParagraph({
  para,
  settled = true,
}: {
  para: string;
  /** False for the paragraph a streaming reply is still growing: its table offers no copy yet. */
  settled?: boolean;
}) {
  const { colors } = useTheme();
  const pictures = splitImages(para);
  if (pictures.length)
    return (
      <View style={{ gap: 10 }}>
        {pictures.map((part, i) =>
          "image" in part ? (
            <MarkdownPicture key={i} image={part.image} />
          ) : (
            <MarkdownParagraph key={i} para={part.text} settled={settled} />
          ),
        )}
      </View>
    );
  const lines = para.split("\n");
  if (
    lines.length > 1 &&
    /^\s*\|?\s*:?-{3,}/.test(lines[1]!) &&
    lines[0]!.includes("|")
  ) {
    const rows = [tableCells(lines[0]!), ...lines.slice(2).map(tableCells)];
    const widths = tableColumnWidths(rows);
    // The copy menu reads the paragraph's own source through the shared table
    // serializer, so the four formats match the desktop's exactly.
    const parsed = splitTables(para).find((segment) => segment.kind === "table")?.table;
    const copyTable = (format: TableCopyFormat, name: string) => {
      if (!parsed) return;
      const payload = tableCopyPayload(parsed, format);
      const write = payload.html
        ? Clipboard.setStringAsync(payload.html, { inputFormat: Clipboard.StringFormat.HTML })
        : Clipboard.setStringAsync(payload.text);
      void write
        .then(() => showToast(`Copied as ${name}`))
        .catch((e) => failedToast(e, `copy the table as ${name}`, { retry: () => copyTable(format, name) }));
    };
    return (
      <View
        style={{
          marginVertical: 8,
          borderWidth: 1,
          borderColor: colors.line,
          borderRadius: 12,
          overflow: "hidden",
        }}
      >
        {/* The header mirrors a code block's: what this is, and its copy. A table
            still streaming offers none until its paragraph settles. */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingStart: 12,
            paddingEnd: 4,
            height: 40,
            borderBottomWidth: 1,
            borderBottomColor: colors.line,
          }}
        >
          <T variant="footnote" tone="secondary">Table</T>
          {settled && parsed ? (
            <MenuButton
              label="Copy table"
              title="Copy table"
              icon="doc.on.doc"
              items={[
                { title: "Markdown", onPress: () => copyTable("markdown", "Markdown") },
                { title: "CSV", onPress: () => copyTable("csv", "CSV") },
                { title: "HTML", onPress: () => copyTable("html", "HTML") },
                { title: "Spreadsheet", onPress: () => copyTable("spreadsheet", "Spreadsheet") },
              ]}
            />
          ) : null}
        </View>
        {/* The scroll view owns horizontal drags that start on the table (`ScrollContent` keeps the
            touch away from ancestors), and the content width is set outright so it is never clamped
            to the column. Vertical drags still reach the transcript. */}
        <ScrollView
          horizontal
          nestedScrollEnabled
          directionalLockEnabled
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
        >
          <ScrollContent style={{ width: widths.reduce((sum, w) => sum + w, 0) + 2 }}>
            {rows.map((row, r) => (
              <View
                key={r}
                style={{
                  flexDirection: "row",
                  backgroundColor: r === 0 ? colors.raised : undefined,
                  borderBottomWidth: r < rows.length - 1 ? 1 : 0,
                  borderBottomColor: colors.line,
                }}
              >
                {widths.map((width, c) => (
                  <View key={c} style={{ width, padding: 12 }}>
                    <T selectable variant={r === 0 ? "label" : "footnote"}>
                      <Inline text={row[c] ?? ""} />
                    </T>
                  </View>
                ))}
              </View>
            ))}
          </ScrollContent>
        </ScrollView>
      </View>
    );
  }
  if (/^#{1,6}\s/.test(para)) {
    // Headings step down with their level (ux-app M17): h1 22, h2 19, h3 17,
    // h4–h6 15 in `secondary`. A screen's own title stays the only larger line.
    const level = para.indexOf(" ");
    return (
      <T
        variant={level === 1 ? "title" : level <= 3 ? "headline" : "label"}
        tone={level >= 4 ? "secondary" : "ink"}
        style={[
          { marginTop: 12 },
          proseDirection(para.replace(/^#{1,6}\s/, "")),
          level === 2 ? { fontSize: 19, lineHeight: 24 } : null,
          level >= 4 ? { fontWeight: "600" } : null,
        ]}
      >
        <Inline text={para.replace(/^#{1,6}\s/, "")} />
      </T>
    );
  }
  if (/^[-*_]{3,}$/.test(para))
    return (
      <View
        style={{
          height: 1,
          backgroundColor: colors.line,
          marginVertical: 8,
        }}
      />
    );
  if (/^>/.test(para)) {
    const quoted = para.replace(/^> ?/gm, "");
    const rtl = proseDirection(quoted);
    return (
      <View
        style={{
          borderColor: colors.line,
          ...(rtl
            ? { borderEndWidth: 2, paddingEnd: 16 }
            : { borderStartWidth: 2, paddingStart: 16 }),
        }}
      >
        <T variant="prose" tone="secondary" selectable style={rtl}>
          <Inline text={quoted} />
        </T>
      </View>
    );
  }
  if (/^(?:[-*+] |\d+\. )/m.test(para))
    return (
      <View style={{ gap: 8 }}>
        {para.split("\n").map((line, i) => {
          const match = /^(\s*)([-*+]|\d+\.)\s(.*)$/.exec(line);
          // Checklist items (`- [ ] item`) show a checkbox instead of a bullet.
          const task = match ? /^\[( |x|X)\]\s+(.*)$/.exec(match[3]!) : null;
          const checked = task ? task[1] !== " " : false;
          const itemText = task ? task[2]! : (match?.[3] ?? line);
          const rtl = proseDirection(itemText);
          const indent = match ? Math.min(match[1]!.length * 4, 32) : 0;
          return (
            <View
              key={i}
              style={{
                flexDirection: rtl ? "row-reverse" : "row",
                ...(rtl ? { paddingEnd: indent } : { paddingStart: indent }),
                gap: 10,
              }}
            >
              {task ? (
                <View
                  accessible
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked }}
                  style={{ minWidth: 15, paddingTop: 3 }}
                >
                  <Icon
                    name={checked ? "checkmark.square.fill" : "square"}
                    size={19}
                    color={checked ? colors.accent : colors.secondary}
                  />
                </View>
              ) : (
                match && (
                  <T variant="prose" tone="secondary" style={{ minWidth: 15 }}>
                    {/\d/.test(match[2]!) ? match[2] : "•"}
                  </T>
                )
              )}
              <T
                variant="prose"
                selectable
                tone={checked ? "secondary" : "ink"}
                style={[
                  {
                    flex: 1,
                    textDecorationLine: checked ? "line-through" : "none",
                  },
                  rtl,
                ]}
              >
                <Inline text={itemText} checklist={!!task} />
              </T>
            </View>
          );
        })}
      </View>
    );
  return (
    <T variant="prose" selectable style={proseDirection(para)}>
      <Inline text={para} />
    </T>
  );
});

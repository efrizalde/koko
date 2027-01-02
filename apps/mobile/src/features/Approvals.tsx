import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Linking, View } from "react-native";
import {
  array,
  connectorApproval,
  connectorApprovalResponse,
  isUserInput,
  planReadOnce,
  questionResponse,
  questionsFor,
  record,
  string,
} from "../../../../packages/koko-client/src/userInput";
import {
  type ApprovalDecision,
  type ApprovalRequest,
  type AsyncQuestionRequest,
} from "../state/protocol";
import { errorText, loadThread, rpc } from "../state/runtime";
import { ApprovalCard, QuestionChoices, type CardAnswer } from "../components/beui/ApprovalCard";
import { answerValues, dismissesKeyboard } from "../state/questionAnswer";
import { browserConsent, browserConsentCopy, type BrowserConsent, type BrowserConsentChoice } from "../../../../packages/koko-client/src/browserTools";
import { secretRequestInput } from "../../../../packages/koko-client/src/secretRequest";
import { isSecretElicitationField } from "../../../../packages/koko-client/src/elicitationSecrets";
import { SecretRequestCard } from "./SecretRequest";
import { briefProposalInput, leadGitCardInput, settingsProposalInput } from "../../../../packages/koko-client/src/coordinatorCards";
import { BriefProposalCard, GitApprovalCard, SettingsProposalCard } from "./CoordinatorCards";
import {
  deadlineState,
  defaultOption,
  formatCountdown,
  loginRequestInput,
  permissionRequestInput,
  promptRequestInput,
  questionDeadline,
  replyInChatMessage,
} from "../../../../packages/koko-client/src/requestCards";
import { draftRestoreLines } from "../../../../packages/koko-client/src/questionDrafts";
import { pickRequestInput } from "../../../../packages/koko-client/src/pickRequest";
import { answerKind, answerStubTitle, visualAnswerInput, ANSWER_COPY } from "../../../../packages/koko-client/src/visualAnswer";
import { displayCommand } from "../../../../packages/koko-client/src/displayCommand";
import { commandOf } from "../../../../packages/koko-client/src/signIn";
import { approvalHeadline, toolLine, unwrapShellCommand } from "../../../../packages/koko-client/src/toolActivity";
import type { QuestionDeadline } from "../state/protocol";
import { actOnRequest, useRequestProgress } from "../state/requestProgress";
import { clearQuestionDraftIfUnchanged, questionDraft, queueQuestionRestore, saveQuestionDraft, useQuestionDrafts } from "../state/questionDrafts";
import {
  agentFor,
  LoginRequestCard,
  PermissionRequestCard,
  PickRequestCard,
  PromptRequestCard,
  RequestCardShell,
  RequestHeader,
  respondApproval,
} from "./RequestCards";
export { QuestionChoices } from "../components/beui/ApprovalCard";
import { Code } from "../ui/Markdown";
import { showToast } from "../ui/Toast";
import {
  Button,
  ErrorBanner,
  Field,
  Icon,
  T,
  Tap,
  styles,
} from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { useForegroundNow } from "../ui/useForegroundNow";

/** A card that asks the user something (not a tool approval or a summoned
 *  sign-in/secret/pick card): these hoist into the question sheet (#599). */
export function isQuestionApproval(approval: ApprovalRequest): boolean {
  return isUserInput(approval) && !connectorApproval(approval);
}

export function AsyncQuestions({
  request,
  threadId,
}: {
  request: AsyncQuestionRequest;
  threadId: string;
}) {
  const [answers, setAnswers] = useState<CardAnswer[]>(
    request.questions.map(() => ({ selected: [], custom: "" })),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Kept answers reopen where the user left them.
  const drafts = useQuestionDrafts();
  const [draftAdopted, setDraftAdopted] = useState(false);
  const keptAsync = drafts[`async:${request.id}`];
  if (keptAsync && !draftAdopted) {
    setDraftAdopted(true);
    setAnswers(request.questions.map((_, i) => {
      const a = keptAsync.answers.find((x) => x.id === String(i));
      // A kept draft restores both halves: the pick and its note.
      return a?.touched
        ? {
            selected: a.selected,
            custom: a.custom,
            explicitPick: a.selected.length > 0,
          }
        : { selected: [], custom: "" };
    }));
  }
  useEffect(() => {
    saveQuestionDraft({
      key: `async:${request.id}`,
      threadId,
      updatedAt: Date.now(),
      answers: request.questions.map((q, i) => {
        const answer = answers[i] ?? { selected: [], custom: "" };
        return {
          id: String(i),
          title: q.title,
          selected: answer.selected,
          custom: answer.custom,
          touched: answer.selected.length > 0 || answer.custom !== "",
        };
      }),
    });
  }, [answers, request.id, threadId]);
  async function send() {
    setBusy(true);
    const sentDraft = questionDraft(`async:${request.id}`)?.answers;
    try {
      await rpc("threads.answer", {
        thread_id: threadId,
        request_id: request.id,
        // One string per question, option first and note second, as desktop sends.
        answers: answers.map((answer) =>
          answerValues({ custom: true }, answer).join(", "),
        ),
      });
      clearQuestionDraftIfUnchanged(`async:${request.id}`, sentDraft);
      await loadThread(threadId);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e) {
      setError(errorText(e, "send your answer"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <RequestCardShell label="A quick question">
      <RequestHeader icon="text.bubble" title="A quick question" />
      <ApprovalCard
        busy={busy}
        questions={request.questions.map((q, i) => ({
          id: String(i),
          title: q.title,
          options: q.options.map((label) => ({ label })),
          custom: true,
        }))}
        answers={Object.fromEntries(
          answers.map((answer, i) => [String(i), answer]),
        )}
        onChange={(id, answer, source) => {
          if (dismissesKeyboard(source)) Keyboard.dismiss();
          setAnswers((prev) =>
            prev.map((v, i) => (String(i) === id ? answer : v)),
          );
        }}
        onSubmit={() => void send()}
      />
      <ErrorBanner error={error} />
    </RequestCardShell>
  );
}
export function ApprovalPanel({ approval }: { approval: ApprovalRequest }) {
  // A secret request has its own card: a masked field, and the value never stays here.
  const secret = secretRequestInput(approval);
  if (secret) return <SecretRequestCard approval={approval} input={secret} />;
  // The Coordinator's own cards: the brief and settings proposals, and git approvals.
  const brief = briefProposalInput(approval);
  if (brief) return <BriefProposalCard approval={approval} input={brief} />;
  const settings = settingsProposalInput(approval);
  if (settings) return <SettingsProposalCard approval={approval} input={settings} />;
  const git = leadGitCardInput(approval);
  if (git) return <GitApprovalCard approval={approval} input={git} />;
  // The daemon's summoned cards (sign-in, password prompt, macOS permission, point for me).
  const login = loginRequestInput(approval);
  if (login) return <LoginRequestCard approval={approval} input={login} />;
  const prompt = promptRequestInput(approval);
  if (prompt) return <PromptRequestCard approval={approval} input={prompt} />;
  const permission = permissionRequestInput(approval);
  if (permission) return <PermissionRequestCard approval={approval} input={permission} />;
  const pick = pickRequestInput(approval);
  if (pick) return <PickRequestCard approval={approval} input={pick} />;
  const browser = browserConsent(approval);
  if (browser) return <BrowserConsentCard approval={approval} consent={browser} />;
  // A visual that asks is answered under the visual; this stub stands in when it is not loaded.
  if (visualAnswerInput(approval)) return <VisualAnswerStub approval={approval} />;
  return <DecisionPanel approval={approval} />;
}

/** An agent asks to open a site, take a step or hand its browser over. */
function BrowserConsentCard({ approval, consent }: { approval: ApprovalRequest; consent: BrowserConsent }) {
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const copy = browserConsentCopy(consent);
  const answer = async (choice: BrowserConsentChoice) => {
    setSending(choice.id);
    setError("");
    try {
      await respondApproval(approval, choice.decision);
      // Taking over a browser means going to it.
      if (consent.ask === "hand_over" && choice.id === "once") router.push({ pathname: "/agent-browser", params: { threadId: approval.thread_id } });
    } catch (e) {
      setError(errorText(e, "send your answer"));
      setSending(null);
    }
  };
  return (
    <RequestCardShell label={copy.title}>
      <RequestHeader attention title={copy.title} meta={copy.meta} />
      <ErrorBanner error={error} />
      <View style={{ gap: space.sm }}>
        {copy.choices.map((choice, index) => (
          <Button
            key={choice.id}
            role={index === 0 ? "prominent" : choice.id === "deny" ? "plain" : "tinted"}
            busy={sending === choice.id}
            disabled={!!sending && sending !== choice.id}
            onPress={() => void answer(choice)}
          >
            {choice.label}
          </Button>
        ))}
      </View>
    </RequestCardShell>
  );
}

function VisualAnswerStub({ approval }: { approval: ApprovalRequest }) {
  const input = visualAnswerInput(approval)!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <RequestCardShell>
      <RequestHeader icon="viewfinder" title={answerStubTitle(answerKind(input.schema ?? null), agentFor(approval.thread_id), input.title)} meta="Scroll up to the visual to choose, or skip it." />
      <ErrorBanner error={error} />
      <Button
        busy={busy}
        onPress={() => {
          setBusy(true);
          respondApproval(approval, { decision: "deny" }).catch((e) => {
            setError(errorText(e, "send your answer"));
            setBusy(false);
          });
        }}
      >
        {ANSWER_COPY.skip}
      </Button>
    </RequestCardShell>
  );
}

/** Pause the daemon's countdown while the reader interacts; resume 5 s after the last touch. */
function usePauseController(approvalId: string, enabled: boolean) {
  const paused = useRef(false);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A failed pause must not read as paused here: the countdown keeps
  // running, so clearing the flag lets the next touch try again. A failed
  // resume restores it and retries on a timer, so the deadline does not
  // stay held with nothing left to release it.
  const send = (action: "pause" | "resume") =>
    void actOnRequest(approvalId, action).catch(() => {
      paused.current = action === "resume";
      if (action === "resume" && mounted.current) {
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => latest.current(), 5000);
      }
    });
  const resume = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (paused.current) {
      paused.current = false;
      send("resume");
    }
  };
  const latest = useRef(resume);
  latest.current = resume;
  // A card that leaves while paused must not hold the deadline forever.
  useEffect(
    () => () => {
      mounted.current = false;
      latest.current();
    },
    [],
  );
  return () => {
    if (!enabled) return;
    if (!paused.current) {
      paused.current = true;
      send("pause");
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => latest.current(), 5000);
  };
}

/** "Going with “Option A” in 9:41 unless you pick", or paused, or held. Calm to the end: no red. */
function DeadlineLine({ approvalId, deadline, chosen }: { approvalId: string; deadline: QuestionDeadline; chosen: string | null }) {
  const { colors } = useTheme();
  const progress = useRequestProgress(approvalId);
  const now = useForegroundNow(progress?.phase === "held" ? null : 1000);
  const [holding, setHolding] = useState(false);
  const state = deadlineState(deadline, progress, now);
  if (state.phase === "held")
    return (
      <T variant="footnote" tone="muted">
        Koko waits for your answer.
      </T>
    );
  const time = formatCountdown(state.remainingMs);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }} accessibilityRole="timer" accessibilityLiveRegion="none">
      <Icon name={state.phase === "paused" ? "pause.circle" : "clock"} size={14} color={colors.secondary} />
      <T variant="footnote" tone="secondary" style={{ flex: 1, fontVariant: ["tabular-nums"] }}>
        {state.phase === "paused"
          ? `Paused while you choose. ${time} left`
          : `Going with ${chosen ? `“${chosen}”` : "the defaults"} in ${time} unless you pick`}
      </T>
      <Tap
        label="Wait for me"
        disabled={holding}
        onPress={() => {
          setHolding(true);
          void actOnRequest(approvalId, "hold").catch((e) => {
            setHolding(false);
            showToast(errorText(e, "hold this question"));
          });
        }}
        style={{ alignItems: "center", justifyContent: "center" }}
      >
        <T variant="footnote" tone="accent">
          Wait for me
        </T>
      </Tap>
    </View>
  );
}
function DecisionPanel({ approval }: { approval: ApprovalRequest }) {
  const { colors } = useTheme();
  const input = record(approval.input);
  const connector = connectorApproval(approval);
  const questions = questionsFor(approval);
  const deadline = questionDeadline(approval);
  // A question with a deadline starts on the option it falls back to.
  const [selected, setSelected] = useState<Record<string, string[]>>(() =>
    Object.fromEntries(
      questions.flatMap((q) => {
        const index = defaultOption(deadline, q);
        return index >= 0 ? [[q.id, [q.options[index]!.label]]] : [];
      }),
    ),
  );
  const touch = usePauseController(approval.id, !!deadline);
  const chosenDefault = deadline && questions.length === 1 ? (deadline.defaults[questions[0]!.title] ?? null) : null;
  const [custom, setCustom] = useState<Record<string, string>>({});
  // Kept draft answers reopen where the user left them; the store hydrates once at start.
  const drafts = useQuestionDrafts();
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [draftAdopted, setDraftAdopted] = useState(false);
  const kept = drafts[approval.id];
  if (kept && !draftAdopted) {
    setDraftAdopted(true);
    setSelected((s) => ({ ...s, ...Object.fromEntries(kept.answers.filter((a) => a.touched).map((a) => [a.id, a.selected])) }));
    setCustom((c) => ({ ...c, ...Object.fromEntries(kept.answers.filter((a) => a.custom).map((a) => [a.id, a.custom])) }));
    setTouched(Object.fromEntries(kept.answers.filter((a) => a.touched).map((a) => [a.id, true])));
  }
  useEffect(() => {
    if (!questions.length) return;
    saveQuestionDraft({
      key: approval.id,
      threadId: approval.thread_id,
      updatedAt: Date.now(),
      answers: questions.filter((q) => !q.secret).map((q) => ({
        id: q.id,
        title: q.title,
        selected: selected[q.id] ?? [],
        custom: custom[q.id] ?? "",
        touched: !!touched[q.id],
      })),
    });
  }, [approval.id, approval.thread_id, selected, custom, touched]);
  const [value, setValue] = useState(string(input.prefill ?? input.value));
  const [valueTouched, setValueTouched] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  // Secret form fields show masked with a Show/Hide toggle; their values are
  // cleared from state once the answer is sent or declined.
  const [shownSecrets, setShownSecrets] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [details, setDetails] = useState(false);
  const [urlOpened, setUrlOpened] = useState(false);
  const userInput = isUserInput(approval) && !connector;
  const elicitation = approval.tool_name === "mcp_elicitation";
  const isUrl = elicitation && input.mode === "url";
  const schema = record(input.requestedSchema ?? input.requested_schema);
  const properties = record(schema.properties);
  async function respond(decision: ApprovalDecision) {
    setBusy(true);
    setError("");
    const sentDraft = questionDraft(approval.id)?.answers;
    // Declining returns what was typed to the composer as an unsent draft, the
    // same words an expired question offers back. Secret answers are never in
    // the saved draft, so they never return.
    const declined = decision.decision === "deny" ? questionDraft(approval.id) : undefined;
    const returned = [
      ...(declined ? draftRestoreLines(declined) : []),
      ...(decision.decision === "deny" && valueTouched && value.trim() && (approval.tool_name === "ui_input" || approval.tool_name === "ui_editor")
        ? [replyInChatMessage(approval.summary || "Question", value.trim())]
        : []),
    ];
    try {
      await respondApproval(approval, decision);
      if (returned.length) queueQuestionRestore(approval.thread_id, returned);
      clearQuestionDraftIfUnchanged(approval.id, sentDraft);
      setFields((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([key]) => !isSecretElicitationField(key, properties[key]),
          ),
        ),
      );
      setShownSecrets({});
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e) {
      setError(errorText(e, "respond to the request"));
    } finally {
      setBusy(false);
    }
  }
  function submit() {
    try {
      let response: unknown;
      if (questions.length)
        response = questionResponse(
          approval,
          questions.map((q) =>
            answerValues(q, {
              selected: selected[q.id] ?? [],
              custom: custom[q.id] ?? "",
            }),
          ),
        );
      else if (elicitation) {
        const content: Record<string, unknown> = {};
        for (const [key, raw] of Object.entries(properties)) {
          const spec = record(raw);
          // A schema default never prefills a secret field.
          const v = isSecretElicitationField(key, spec)
            ? (fields[key] ?? "")
            : (fields[key] ??
              (spec.default === undefined
                ? ""
                : typeof spec.default === "object"
                  ? JSON.stringify(spec.default)
                  : String(spec.default)));
          if (!v && array(schema.required).includes(key))
            throw new Error(`Enter ${string(spec.title) || key} to continue.`);
          if (!v) continue;
          if (spec.type === "boolean") content[key] = v === "true";
          else if (spec.type === "number" || spec.type === "integer") {
            const n = Number(v);
            if (
              !Number.isFinite(n) ||
              (spec.type === "integer" && !Number.isInteger(n))
            )
              throw new Error(`Enter a valid number for ${key}.`);
            content[key] = n;
          } else if (spec.type === "object" || spec.type === "array")
            content[key] = JSON.parse(v);
          else content[key] = v;
        }
        response = { action: "accept", ...(isUrl ? {} : { content }) };
      } else response = { value };
      void respond({ decision: "submit", response });
    } catch (e) {
      setError(errorText(e, "submit your answer"));
    }
  }
  const activity = toolLine({ id: approval.id, name: approval.tool_name, input: approval.input }, false);
  const command = activity.kind === "command" ? unwrapShellCommand(commandOf(approval.input)) : "";
  // The headline asks the question ("Edit 3 files?"); the screen-reader label matches it.
  const headline = userInput
    ? "Question from agent"
    : approvalHeadline({ id: approval.id, name: approval.tool_name, input: approval.input }, connector);
  return (
    <RequestCardShell label={headline}>
      {userInput ? <RequestHeader icon="text.bubble" title={headline} /> : <RequestHeader attention title={headline} />}
      {(connector || approval.summary !== approval.tool_name) && (
        <T>
          {connector
            ? `${connector.connector} wants to use ${connector.app ?? "an app on your computer"}.`
            : approval.summary}
        </T>
      )}
      {connector?.subtitle && (
        <T variant="footnote" tone="secondary">
          {connector.subtitle}
        </T>
      )}
      {userInput ? (
        <>
          {questions.length > 0 && (
            <ApprovalCard
              questions={questions}
              busy={busy}
              answers={Object.fromEntries(
                questions.map((q) => [
                  q.id,
                  {
                    selected: selected[q.id] ?? [],
                    custom: custom[q.id] ?? "",
                    // Only a touched question can hold an explicit pick;
                    // an untouched deadline default stays unpicked, so
                    // its label offers the written answer instead.
                    explicitPick: !!touched[q.id],
                  },
                ]),
              )}
              onChange={(id, answer, source) => {
                if (dismissesKeyboard(source)) Keyboard.dismiss();
                touch();
                setTouched((t) => (t[id] ? t : { ...t, [id]: true }));
                setSelected((s) => ({ ...s, [id]: answer.selected }));
                setCustom((c) => ({ ...c, [id]: answer.custom }));
              }}
              onSubmit={submit}
            />
          )}
          {deadline && <DeadlineLine approvalId={approval.id} deadline={deadline} chosen={chosenDefault} />}
          {approval.tool_name === "ui_select" && (
            <QuestionChoices
              title="Choose an option"
              options={array(input.options).map((o) => ({ label: String(o) }))}
              selected={[value]}
              onChange={(v) => { Keyboard.dismiss(); setValue(v[0] ?? ""); }}
            />
          )}
          {(approval.tool_name === "ui_input" ||
            approval.tool_name === "ui_editor") && (
            <Field
              label="Your answer"
              value={value}
              onChangeText={(text) => { setValueTouched(true); setValue(text); }}
              multiline
              placeholder={string(input.placeholder)}
            />
          )}
          {elicitation &&
            !isUrl &&
            Object.entries(properties).map(([key, raw]) => {
              const spec = record(raw);
              const secret = isSecretElicitationField(key, spec);
              // A schema default never prefills a secret field.
              const v = secret
                ? (fields[key] ?? "")
                : (fields[key] ??
                  (spec.default === undefined
                    ? ""
                    : typeof spec.default === "object"
                      ? JSON.stringify(spec.default)
                      : String(spec.default)));
              const opts =
                spec.type === "boolean"
                  ? ["true", "false"]
                  : array(spec.enum).map(String);
              if (opts.length)
                return (
                  <QuestionChoices
                    key={key}
                    title={string(spec.title) || key}
                    options={opts.map((label) => ({ label }))}
                    selected={[v]}
                    onChange={(values) => {
                      Keyboard.dismiss();
                      setFields((f) => ({ ...f, [key]: values[0] ?? "" }));
                    }}
                  />
                );
              if (secret) {
                const shown = !!shownSecrets[key];
                return (
                  <View key={key} style={{ gap: space.xs }}>
                    <Field
                      label={`${string(spec.title) || key}${array(schema.required).includes(key) ? "" : " (optional)"}`}
                      value={v}
                      onChangeText={(text) =>
                        setFields((f) => ({ ...f, [key]: text }))
                      }
                      secureTextEntry={!shown}
                      autoCorrect={false}
                      autoCapitalize="none"
                      autoComplete="off"
                      textContentType="none"
                      importantForAutofill="no"
                      spellCheck={false}
                      editable={!busy}
                      placeholder={string(spec.description) || undefined}
                    />
                    <Tap
                      label={shown ? "Hide the value" : "Show the value"}
                      selected={shown}
                      onPress={() =>
                        setShownSecrets((s) => ({ ...s, [key]: !shown }))
                      }
                      style={{ alignSelf: "flex-end", justifyContent: "center", minHeight: 32 }}
                    >
                      <T variant="footnote" tone="secondary">
                        {shown ? "Hide" : "Show"}
                      </T>
                    </Tap>
                  </View>
                );
              }
              return (
                <Field
                  key={key}
                  label={`${string(spec.title) || key}${array(schema.required).includes(key) ? "" : " (optional)"}`}
                  value={v}
                  onChangeText={(text) =>
                    setFields((f) => ({ ...f, [key]: text }))
                  }
                  multiline={spec.type === "array" || spec.type === "object"}
                  keyboardType={
                    spec.type === "number" || spec.type === "integer"
                      ? "numeric"
                      : "default"
                  }
                  placeholder={string(spec.description) || undefined}
                />
              );
            })}
          {isUrl && (
            <Button
              onPress={() => {
                const url = string(input.url);
                if (/^https?:\/\//i.test(url))
                  void Linking.openURL(url)
                    .then(() => setUrlOpened(true))
                    .catch((e) => setError(errorText(e, "open the link")));
              }}
            >
              Open in browser
            </Button>
          )}
        </>
      ) : (
        <>
          {(command || activity.detail) && (
            <View style={{ borderRadius: radius.md, backgroundColor: colors.raised, paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs }}>
              <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }}>
                {command ? "Command" : activity.verb}
              </T>
              <T variant="code" selectable numberOfLines={details ? undefined : 6}>
                {command ? displayCommand(command).text : activity.detail}
              </T>
            </View>
          )}
          <Tap
            label={details ? "Hide input" : "Show input"}
            onPress={() => setDetails(!details)}
            expanded={details}
            style={{ alignSelf: "flex-start", justifyContent: "center", minHeight: 36 }}
          >
            <T variant="footnote" tone="accent">
              {details ? "Hide input" : "Show input"}
            </T>
          </Tap>
          {details && (
            <Code
              text={JSON.stringify(approval.input, null, 2)}
              language={approval.tool_name}
            />
          )}
        </>
      )}
      <ErrorBanner error={error} />
      {userInput ? (
        <>
          {!questions.length && (
            <Button role="prominent"
              busy={busy}
              disabled={isUrl && !urlOpened}
              onPress={() =>
                approval.tool_name === "ui_confirm"
                  ? void respond({
                      decision: "submit",
                      response: { confirmed: true },
                    })
                  : submit()
              }
            >
              {approval.tool_name === "ui_confirm" ? "Confirm" : "Send answer"}
            </Button>
          )}
          <Button
            disabled={busy}
            onPress={() => void respond({ decision: "deny" })}
          >
            Decline
          </Button>
        </>
      ) : (
        <>
          <View style={{ flexDirection: "row", gap: 10 }}>
            <View style={{ flex: 1 }}>
              <Button
                disabled={busy}
                onPress={() => void respond({ decision: "deny" })}
              >
                Deny
              </Button>
            </View>
            <View style={{ flex: 1 }}>
              <Button role="prominent"
                busy={busy}
                onPress={() =>
                  void respond(
                    connector
                      ? {
                          decision: "submit",
                          response: connectorApprovalResponse(null),
                        }
                      : { decision: "allow_once" },
                  )
                }
              >
                Allow once
              </Button>
            </View>
          </View>
          {/* A Plan read approves once only: no remembered row. */}
          {!planReadOnce(approval) && (!connector || connector.persist.includes("session")) && (
            <Tap
              label={
                connector
                  ? "Allow for this session"
                  : "Always allow this action"
              }
              disabled={busy}
              onPress={() =>
                void respond(
                  connector
                    ? {
                        decision: "submit",
                        response: connectorApprovalResponse("session"),
                      }
                    : { decision: "allow_always" },
                )
              }
            >
              <T
                variant="footnote"
                tone="secondary"
                style={{ textAlign: "center" }}
              >
                {connector
                  ? "Allow for this session"
                  : "Always allow this action"}
              </T>
            </Tap>
          )}
        </>
      )}
    </RequestCardShell>
  );
}

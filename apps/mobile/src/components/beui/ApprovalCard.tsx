// Native adaptation of BeUI ApprovalCard (MIT): https://beui.dev/r/approval-card/raw
// Controlled answers, clamped step navigation, selection semantics, and progress.
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { Button, Field, Icon, T, Tap, styles } from "../../ui/primitives";
import { haptics } from "../../ui/haptics";
import { radius, space, useTheme } from "../../ui/theme";
import {
  answerValues,
  noteBesidePick,
  pickAnswer,
  typeAnswer,
  type QuestionAnswer,
} from "../../state/questionAnswer";

/** Scrolls the surrounding question sheet back to this card's top, provided by the sheet when it holds
 *  this one card. Null outside a sheet (or with several cards, where the top is another card): the
 *  reader's position stays where they put it. */
export const QuestionScrollResetContext = createContext<(() => void) | null>(null);
export function QuestionChoices({
  title,
  options,
  selected,
  multiple = false,
  onChange,
  disabled = false,
}: {
  disabled?: boolean;
  title: string;
  options: { label: string; description?: string }[];
  selected: string[];
  multiple?: boolean;
  onChange: (values: string[]) => void;
}) {
  const { colors } = useTheme();
  return (
    <View style={{ gap: 8 }}>
      <T variant="label">{title}</T>
      {multiple && (
        <T variant="footnote" tone="secondary">
          Select all that apply.
        </T>
      )}
      {options.map((option) => (
        <Tap
          disabled={disabled}
          key={option.label}
          selected={selected.includes(option.label)}
          label={option.label}
          onPress={() => {
            onChange(
              multiple
                ? selected.includes(option.label)
                  ? selected.filter((v) => v !== option.label)
                  : [...selected, option.label]
                : [option.label],
            );
            haptics.select();
          }}
          style={[
            styles.line,
            {
              alignItems: "flex-start",
              padding: space.md,
              borderRadius: radius.md,
              borderCurve: "continuous",
              borderWidth: StyleSheet.hairlineWidth * 2,
              borderColor: selected.includes(option.label)
                ? colors.accent
                : colors.line,
              backgroundColor: selected.includes(option.label)
                ? colors.accentSoft
                : undefined,
            },
          ]}
        >
          <Icon
            name={
              selected.includes(option.label)
                ? multiple
                  ? "checkmark.square.fill"
                  : "circle.inset.filled"
                : multiple
                  ? "square"
                  : "circle"
            }
            size={18}
            color={
              selected.includes(option.label) ? colors.accent : colors.muted
            }
          />
          <View style={{ flex: 1, gap: 4 }}>
            <T variant="label">{option.label}</T>
            {option.description && (
              <T variant="footnote" tone="secondary">
                {option.description}
              </T>
            )}
          </View>
        </Tap>
      ))}
    </View>
  );
}

export type CardQuestion = {
  id: string;
  title: string;
  options: { label: string; description?: string }[];
  multiple?: boolean;
  custom?: boolean;
  secret?: boolean;
};
export type CardAnswer = QuestionAnswer;
export function ApprovalCard({
  questions,
  answers,
  onChange,
  onSubmit,
  busy,
}: {
  questions: CardQuestion[];
  answers: Record<string, CardAnswer>;
  onChange: (id: string, answer: CardAnswer) => void;
  onSubmit: () => void;
  busy: boolean;
}) {
  const [step, setStep] = useState(0);
  const current = Math.min(step, questions.length);
  // Each step opens at its top: advancing, going back, and review alike. Only the step change
  // resets, never a re-render within one question, and the first step opens where the sheet put it.
  const resetScroll = useContext(QuestionScrollResetContext);
  const shownStep = useRef(current);
  useEffect(() => {
    if (shownStep.current === current) return;
    shownStep.current = current;
    resetScroll?.();
  }, [current, resetScroll]);
  const question = questions[current];
  const answer = question
    ? (answers[question.id] ?? { selected: [], custom: "" })
    : null;
  const complete = (q: CardQuestion) =>
    !!answers[q.id]?.selected.length || !!answers[q.id]?.custom.trim();
  const { colors } = useTheme();
  return (
    <View style={{ gap: 16 }}>
      <View style={styles.spread}>
        <T variant="footnote" tone="secondary">
          {question
            ? `Question ${current + 1} of ${questions.length}`
            : "Review your answers"}
        </T>
        <View style={[styles.line, { gap: 4 }]}>
          {questions.map((q, i) => (
            <View
              key={q.id}
              style={{
                width: i === current ? 16 : 5,
                height: 5,
                borderRadius: 3,
                backgroundColor:
                  complete(q) || i === current ? colors.accent : colors.line,
              }}
            />
          ))}
        </View>
      </View>
      <Animated.View
        key={question?.id ?? "review"}
        entering={FadeIn.duration(160).reduceMotion(ReduceMotion.System)}
        style={{ gap: 12 }}
      >
        {question && answer ? (
          <>
            <QuestionChoices
              disabled={busy}
              title={question.title}
              options={question.options}
              multiple={question.multiple}
              selected={answer.selected}
              onChange={(selected) =>
                onChange(question.id, pickAnswer(question, answer, selected))
              }
            />
            {(question.custom || !question.options.length) && (
              <Field
                label={
                  !question.options.length
                    ? "Your answer"
                    : noteBesidePick(question) && answer.selected.length
                      ? "Add a note"
                      : "Or write an answer"
                }
                value={answer.custom}
                editable={!busy}
                secureTextEntry={question.secret}
                multiline={!question.secret}
                onChangeText={(custom) =>
                  onChange(question.id, typeAnswer(question, answer, custom))
                }
              />
            )}
          </>
        ) : (
          questions.map((q, i) => (
            <Tap
              key={q.id}
              label={`Edit answer: ${q.title}`}
              disabled={busy}
              onPress={() => setStep(i)}
              style={{ paddingVertical: 8, gap: 5 }}
            >
              <T variant="label">{q.title}</T>
              <T variant="footnote" tone="secondary">
                {q.secret
                  ? "Answer hidden"
                  : answerValues(
                      q,
                      answers[q.id] ?? { selected: [], custom: "" },
                    ).join(", ")}
              </T>
              <T variant="footnote" tone="accent">
                Edit answer
              </T>
            </Tap>
          ))
        )}
      </Animated.View>
      <View style={[styles.line, { gap: 12 }]}>
        {current > 0 && (
          <Button
            disabled={busy}
            onPress={() => setStep(current - 1)}
          >
            Back
          </Button>
        )}
        <View style={{ flex: 1 }}>
          <Button role="prominent"
            busy={busy}
            disabled={
              question ? !complete(question) : !questions.every(complete)
            }
            onPress={() => (question ? setStep(current + 1) : onSubmit())}
          >
            {question
              ? current === questions.length - 1
                ? "Review answers"
                : "Continue"
              : "Send answers"}
          </Button>
        </View>
      </View>
    </View>
  );
}

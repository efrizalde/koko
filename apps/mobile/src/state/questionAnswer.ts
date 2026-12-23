// One question's answer on mobile: its picked options and its written text.
// A single choice that accepts a written answer keeps both halves, the
// option first and the note second, matching the desktop card. A question
// with no written answer, and a secret question, stays exclusive: the pick
// alone sends. Multi-choice is unchanged. Pure, so the rules are testable
// without a device; `ApprovalCard` owns the rendering.

export interface AnswerQuestion {
  multiple?: boolean;
  custom?: boolean;
  secret?: boolean;
}

export interface QuestionAnswer {
  selected: string[];
  custom: string;
}

/** Whether a picked option and a written note may stand together. */
export function noteBesidePick(question: AnswerQuestion): boolean {
  return !question.multiple && !!question.custom && !question.secret;
}

/** Picking options: the note stays where it may stand beside the pick. */
export function pickAnswer(
  question: AnswerQuestion,
  answer: QuestionAnswer,
  selected: string[],
): QuestionAnswer {
  return {
    selected,
    custom: question.multiple || noteBesidePick(question) ? answer.custom : "",
  };
}

/** Typing: the pick stays where a note may stand beside it. */
export function typeAnswer(
  question: AnswerQuestion,
  answer: QuestionAnswer,
  custom: string,
): QuestionAnswer {
  return {
    selected:
      question.multiple || noteBesidePick(question) ? answer.selected : [],
    custom,
  };
}

/** The answer values one question sends, in order. The review step shows
 *  these same values, so what is reviewed is what is sent. */
export function answerValues(
  question: AnswerQuestion,
  answer: QuestionAnswer,
): string[] {
  const note = answer.custom.trim();
  if (question.multiple)
    return note ? [...answer.selected, note] : answer.selected;
  if (answer.selected.length && note && noteBesidePick(question))
    return [answer.selected[0]!, note];
  return answer.selected.length ? answer.selected : note ? [note] : [];
}

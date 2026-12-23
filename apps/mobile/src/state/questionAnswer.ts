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

/** Where one answer change came from. Only a real pick drops the
 *  keyboard. Typing never does, even when it drops an exclusive pick
 *  (a secret question) and explicitPick still reads true. */
export type AnswerChangeSource = "pick" | "type";

export function dismissesKeyboard(source: AnswerChangeSource): boolean {
  return source === "pick";
}

export interface QuestionAnswer {
  selected: string[];
  custom: string;
  /** The reader picked an option themselves. A deadline default starts
   *  selected without this, so it never reads as a pick the reader made. */
  explicitPick?: boolean;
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
    explicitPick: true,
  };
}

/** Typing: an explicit pick stays where a note may stand beside it. An
 *  untouched deadline default is not a pick, so typing first drops it and
 *  the note answers alone. */
export function typeAnswer(
  question: AnswerQuestion,
  answer: QuestionAnswer,
  custom: string,
): QuestionAnswer {
  const keepPick =
    question.multiple || (noteBesidePick(question) && !!answer.explicitPick);
  return {
    selected: keepPick ? answer.selected : [],
    custom,
    explicitPick: answer.explicitPick,
  };
}

/** The written-answer field label for one state. "Add a note" only once a
 *  pick the note rides beside is really there: an explicit single pick, or
 *  at least one multi pick. An untouched deadline default still offers the
 *  written answer as the alternative it is. */
export function noteLabel(
  question: AnswerQuestion,
  answer: QuestionAnswer,
): string {
  if (!question.custom || question.secret || !answer.selected.length)
    return "Or write an answer";
  if (question.multiple || answer.explicitPick) return "Add a note";
  return "Or write an answer";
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

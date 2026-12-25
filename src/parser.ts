import type { QaAnswer } from "./types";
import { AnswerResolutionError } from "./question-options";

// A deliberate refusal needs a new capture. A malformed response can use the repair attempt.
export class NoAnswerError extends Error {}

export function parseCodexAnswer(rawInput: string): QaAnswer {
  const raw = rawInput.trim();
  const candidate = raw.match(/^```(?:json)?\s*([\s\S]*?)```$/i)?.[1] ?? raw;
  let value: unknown;
  try { value = JSON.parse(candidate); }
  catch { throw new AnswerResolutionError("The model did not return valid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AnswerResolutionError("The model did not return an answer object.");
  }
  const data = value as Record<string, unknown>;
  const legacy = "answer_label" in data && !("option_label" in data || "option_number" in data);
  const fields = legacy
    ? ["question_text", "answer_label", "answer_text", "confidence", "reason"]
    : ["question_text", "option_label", "option_number", "answer_text", "confidence"];
  if (Object.keys(data).some((field) => !fields.includes(field))) {
    throw new AnswerResolutionError("The model returned unexpected answer fields.");
  }
  const labelField = legacy ? data.answer_label : data.option_label;
  const numberField = legacy ? "" : data.option_number;
  const { question_text: question, answer_text: answer, confidence } = data;
  if (typeof question !== "string" || typeof answer !== "string" ||
      typeof labelField !== "string" || typeof numberField !== "string" ||
      typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new AnswerResolutionError("The model returned invalid answer fields.");
  }
  const label = labelField.trim();
  const number = numberField.trim();
  if ((label && number) || (label && !/^(?:[A-ZА-ЯЁ]|[1-9]\d{0,2})$/iu.test(label)) ||
      (number && !/^[1-9]\d{0,2}$/u.test(number))) {
    throw new AnswerResolutionError("The model returned an invalid option label or number.");
  }
  const text = answer.trim();
  if (!text && !label && !number) throw new NoAnswerError("No clear answer. Capture one complete question and its options.");
  if (!text) throw new AnswerResolutionError("The model returned an empty answer.");
  return { questionText: question.trim(), label: label || number, text, confidence, raw };
}

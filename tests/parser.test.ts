import test from "node:test";
import assert from "node:assert/strict";
import { NoAnswerError, parseCodexAnswer } from "../src/parser";
import { AnswerResolutionError } from "../src/question-options";

test("parses schema-shaped JSON", () => {
  assert.deepEqual(parseCodexAnswer('{"question_text":"What is France’s capital?","option_label":"B","option_number":"","answer_text":"Paris","confidence":0.92}'), {
    questionText: "What is France’s capital?", label: "B", text: "Paris", confidence: 0.92,
    raw: '{"question_text":"What is France’s capital?","option_label":"B","option_number":"","answer_text":"Paris","confidence":0.92}'
  });
});

test("uses numeric option when letter is empty", () => {
  assert.equal(parseCodexAnswer('{"question_text":"Q","option_label":"","option_number":"2","answer_text":"Seven","confidence":1}').label, "2");
});

test("ignores legacy reason output", () => {
  const answer = parseCodexAnswer('{"question_text":"Q?","answer_label":"A","answer_text":"One","confidence":1,"reason":"Do not expose"}');
  assert.equal(answer.questionText, "Q?");
  assert.equal("reason" in answer, false);
});

const response = { question_text: "Which number?", option_label: "", option_number: "3", answer_text: "3.14", confidence: .9 };

test("accepts one complete JSON block and preserves decimals", () => {
  const parsed = parseCodexAnswer("```json\n" + JSON.stringify(response) + "\n```");
  assert.equal(parsed.label, "3");
  assert.equal(parsed.text, "3.14");
});

test("rejects empty or invalid responses without a text fallback", () => {
  for (const raw of ["", "  ", "null", "[]", "{}", "C — 42", "No answer returned", "{", "```json\n{}\n```"]) {
    assert.throws(() => parseCodexAnswer(raw), AnswerResolutionError);
  }
});

test("rejects invalid answer fields and conflicting choices", () => {
  for (const changes of [
    { answer_text: "  " }, { answer_text: {} }, { question_text: [] }, { question_text: undefined },
    { option_number: null }, { option_number: "1.5" }, { option_number: "0" }, { option_label: "A" }, { answer_label: "C" },
    { option_label: "B,C", option_number: "" }, { confidence: 1.5 }, { confidence: -1 }, { confidence: "99%" }
  ]) {
    assert.throws(() => parseCodexAnswer(JSON.stringify({ ...response, ...changes })), AnswerResolutionError);
  }
});

test("an explicit refusal asks for a new capture instead of a repair", () => {
  const raw = JSON.stringify({ ...response, question_text: "", option_number: "", answer_text: "", confidence: 0 });
  assert.throws(() => parseCodexAnswer(raw), NoAnswerError);
});

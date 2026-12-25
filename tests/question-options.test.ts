import test from "node:test";
import assert from "node:assert/strict";
import { AnswerResolutionError, formatAnswer, parseOcrPayload, reconcileAnswer } from "../src/question-options";

function context(lines: string[]) {
  return parseOcrPayload(JSON.stringify({ lines: lines.map((text) => ({ text, confidence: 1 })) }));
}

test("reconciles a correct letter label to canonical visible option text", () => {
  const resolved = reconcileAnswer({ questionText: "What is 2 + 2?", label: "B", text: "4", confidence: 1, raw: "{}" }, context(["What is 2 + 2?", "A. 3", "B. 4", "C. 5"]));
  assert.equal(formatAnswer(resolved), "B — 4");
});

test("the image answer keeps its wording and flags a difference from OCR", () => {
  const resolved = reconcileAnswer({ questionText: "What is 2 + 2?", label: "B", text: "four", confidence: 1, raw: "{}" }, context(["What is 2 + 2?", "A. 3", "B. 4", "C. 5"]), { authority: "vision-image" });
  assert.equal(formatAnswer(resolved), "B — four");
  assert.equal(resolved.needsReview, true);
});

test("maps missing label and malformed duplicated answer text to one exact option", () => {
  const resolved = reconcileAnswer({ questionText: "Q", label: "", text: "4 — 4", confidence: .8, raw: "{}" }, context(["Q", "A. 3", "B. 4", "C. 5"]));
  assert.equal(resolved.label, "B");
  assert.equal(resolved.text, "4");
  assert.equal(formatAnswer(resolved), "B — 4");
});

test("supports numeric and Russian-style numbered options", () => {
  const resolved = reconcileAnswer({ questionText: "Сколько?", label: "2", text: "семь", confidence: 1, raw: "{}" }, context(["Сколько будет 3 + 4?", "1. шесть", "2. семь", "3. восемь"]));
  assert.equal(formatAnswer(resolved), "2 — семь");
});

test("accepts a single OCR line and parses inline letter options", () => {
  const parsed = context(["What is 2 + 2? A. 3 B. 4 C. 5"]);
  assert.equal(parsed.questionText, "What is 2 + 2?");
  assert.deepEqual(parsed.options, [{ label: "A", text: "3" }, { label: "B", text: "4" }, { label: "C", text: "5" }]);
  assert.equal(formatAnswer(reconcileAnswer({ questionText: "", label: "B", text: "4", confidence: 1, raw: "{}" }, parsed)), "B — 4");
});

test("rejects an ambiguous option match so one bounded repair can run", () => {
  assert.throws(() => reconcileAnswer({ questionText: "Q", label: "", text: "Same", confidence: .5, raw: "{}" }, context(["Q", "A. Same", "B. Same"])), AnswerResolutionError);
});

test("open-ended questions keep answer text without inventing a label", () => {
  const resolved = reconcileAnswer({ questionText: "Name a protocol", label: "", text: "DNS", confidence: .9, raw: "{}" }, context(["Name a protocol", "that resolves host names"]));
  assert.equal(resolved.label, "");
  assert.equal(formatAnswer(resolved), "DNS");
});

test("only the image can supply an option number when OCR cannot identify the choices", () => {
  const answer = { questionText: "Choose one", label: "2", text: "seven", confidence: .9, raw: "{}" };
  const parsed = context(["Choose the correct result"]);
  const resolved = reconcileAnswer(answer, parsed, { authority: "vision-image" });
  assert.equal(formatAnswer(resolved), "2 — seven");
  const uncertain = reconcileAnswer(answer, parsed, { authority: "ocr-text" });
  assert.equal(uncertain.label, "");
  assert.equal(uncertain.needsReview, true);
});

test("an inferred 1-based ordinal from visually ordered unlabeled choices is preserved without inventing a letter", () => {
  const parsed = context([
    "Which Promise.all behavior is guaranteed?",
    "Each callback runs on a dedicated operating-system thread.",
    "Fulfillment values are emitted immediately in settlement order.",
    "The resulting array preserves the iterable's input order regardless of fulfillment order.",
    "Rejections are ignored when a later promise fulfills."
  ]);
  assert.deepEqual(parsed.options, []);
  const resolved = reconcileAnswer({ questionText: "Which Promise.all behavior is guaranteed?", label: "3", text: "The resulting array preserves the iterable's input order regardless of fulfillment order.", confidence: .95, raw: "{}" }, parsed, { authority: "vision-image" });
  assert.equal(resolved.label, "3");
  assert.equal(formatAnswer(resolved), "3 — The resulting array preserves the iterable's input order regardless of fulfillment order.");
  assert.doesNotMatch(formatAnswer(resolved), /^[A-Z]\s+—/u);
});

function orderedContext(optionTexts: string[]) {
  return parseOcrPayload(JSON.stringify({ lines: [
    { text: "Sat 18 Jul 00:44", confidence: 1, x: .9, y: .98, width: .09, height: .014 },
    { text: "Build 2026.07", confidence: 1, x: .02, y: .02, width: .08, height: .014 },
    { text: "Which implementation is correct?", confidence: 1, x: .24, y: .82, width: .6, height: .028 },
    ...optionTexts.map((text, index) => ({ text, confidence: .99, x: .25, y: .65 - index * .07, width: .6, height: .025 }))
  ] }));
}

test("a missing label on ordered OCR choices uses the unique matching ordinal", () => {
  const parsed = orderedContext(["First implementation", "Second implementation", "Correct third implementation", "Fourth implementation"]);
  assert.deepEqual(parsed.options, []);
  assert.deepEqual(parsed.orderedOptions?.map((option) => option.label), ["1", "2", "3", "4"]);
  const resolved = reconcileAnswer({ questionText: "Q", label: "", text: "Correct third implementation", confidence: .9, raw: "{}" }, parsed);
  assert.equal(formatAnswer(resolved), "3 — Correct third implementation");
});

test("rejects a letter on unnumbered OCR choices", () => {
  const parsed = orderedContext(["First implementation", "Second implementation", "Third implementation", "Fourth implementation"]);
  for (const text of ["Third implementation", "Useful paraphrased implementation"]) {
    assert.throws(() => reconcileAnswer({ questionText: "Q", label: "C", text, confidence: .8, raw: "{}" }, parsed, { finalAttempt: true }), AnswerResolutionError);
  }
});

test("a visibly labeled C option remains C", () => {
  const parsed = context(["Which implementation?", "A. First", "B. Second", "C. Correct third"]);
  const resolved = reconcileAnswer({ questionText: "Q", label: "C", text: "Correct third", confidence: .9, raw: "{}" }, parsed);
  assert.equal(formatAnswer(resolved), "C — Correct third");
});

test("a true numeric 1/2/3 option list remains labeled", () => {
  const parsed = context(["Choose the result", "1. First", "2. Second", "3. Third"]);
  assert.deepEqual(parsed.options.map((option) => option.label), ["1", "2", "3"]);
  assert.equal(formatAnswer(reconcileAnswer({ questionText: "Q", label: "2", text: "Second", confidence: .9, raw: "{}" }, parsed)), "2 — Second");
});

test("unrelated sequential-looking UI noise outside coherent geometry does not create choices", () => {
  const parsed = parseOcrPayload(JSON.stringify({ lines: [
    { text: "Dashboard", confidence: 1, x: .4, y: .9, width: .2, height: .03 },
    { text: "1. Module", confidence: 1, x: .05, y: .8, width: .1, height: .02 },
    { text: "2. Alerts", confidence: 1, x: .75, y: .5, width: .1, height: .04 },
    { text: "3. Build", confidence: 1, x: .2, y: .1, width: .1, height: .015 }
  ] }));
  assert.deepEqual(parsed.options, []);
  assert.deepEqual(parsed.orderedOptions, []);
});

test("clock and build noise plus a same-left question do not shift four unlabeled card ordinals", () => {
  const line = (text: string, x: number, y: number, height = .026) => ({ text, confidence: .98, x, y, width: .62, height });
  const parsed = parseOcrPayload(JSON.stringify({ lines: [
    line("00:47 remaining", .82, .92, .02), line("Build 2026.07", .04, .10, .018), line("Snapshot isolation question", .25, .78, .035),
    line("Dirty reads", .25, .66), line("Write skew", .25, .59), line("Repeatable reads", .25, .52), line("Phantom cleanup", .25, .45),
    line("1. Navigation", .03, .84, .018), line("2. Progress", .82, .30, .018), line("3. Footer", .05, .05, .018)
  ] }));
  assert.deepEqual(parsed.options, []);
  assert.deepEqual(parsed.orderedOptions?.map((choice) => choice.text), ["Dirty reads", "Write skew", "Repeatable reads", "Phantom cleanup"]);
  assert.equal(formatAnswer(reconcileAnswer({ questionText: "Q", label: "2", text: "Write skew", confidence: .9, raw: "{}" }, parsed)), "2 — Write skew");
});

test("a potentially truncated three-choice OCR group does not veto a useful numeric model ordinal", () => {
  const parsed = orderedContext(["Visible second", "Visible third", "Visible fourth"]);
  const resolved = reconcileAnswer({ questionText: "Q", label: "3", text: "Visible third", confidence: .9, raw: "{}" }, parsed, { authority: "vision-image" });
  assert.equal(formatAnswer(resolved), "3 — Visible third");
  assert.equal(resolved.needsReview, true);
});

test("an ordinal conflict requires review for the image and fails both OCR attempts", () => {
  const parsed = orderedContext(["First", "Second", "Exact chosen wording", "Fourth"]);
  const completion = { questionText: "Q", label: "2", text: "Exact chosen wording", confidence: .9, raw: "{}" };
  const result = reconcileAnswer(completion, parsed, { authority: "vision-image" });
  assert.equal(formatAnswer(result), "2 — Exact chosen wording");
  assert.equal(result.needsReview, true);
  for (const finalAttempt of [false, true]) {
    assert.throws(() => reconcileAnswer(completion, parsed, { authority: "ocr-text", finalAttempt }), AnswerResolutionError);
  }
});

test("vision letter/text OCR conflict preserves useful model result without repair error", () => {
  const parsed = context(["Q", "A. First", "B. Second", "C. Third"]);
  const completion = { questionText: "Q", label: "B", text: "Third", confidence: .8, raw: "{}" };
  assert.equal(formatAnswer(reconcileAnswer(completion, parsed, { authority: "vision-image" })), "B — Third");
  assert.throws(() => reconcileAnswer(completion, parsed, { authority: "ocr-text" }), /conflicts/);
});

test("after repair an image answer can keep useful text with a warning and no label", () => {
  const resolved = reconcileAnswer({ questionText: "Q", label: "", text: "Useful answer", confidence: .7, raw: "{}" }, context(["Q text", "A. One", "B. Two"]), { authority: "vision-image", finalAttempt: true });
  assert.equal(resolved.label, "");
  assert.equal(formatAnswer(resolved), "Useful answer");
  assert.equal(resolved.needsReview, true);
});

test("rejects conflicting, missing and out-of-range OCR choices after repair", () => {
  const parsed = context(["Q text", "A. One", "B. Two", "C. Three"]);
  for (const [label, text] of [["B", "Three"], ["Z", "Three"], ["Z", "None"], ["B", "None"], ["", "None"]]) {
    const conflict = { questionText: "Q", label, text, confidence: .7, raw: "{}" };
    for (const finalAttempt of [false, true]) {
      assert.throws(() => reconcileAnswer(conflict, parsed, { authority: "ocr-text", finalAttempt }), AnswerResolutionError);
    }
  }
});

test("empty answer remains an actionable reconciliation error", () => {
  assert.throws(() => reconcileAnswer({ questionText: "Q", label: "B", text: "", confidence: 0, raw: "{}" }, context(["Q text", "A. One", "B. Two"]), { finalAttempt: true }), /answer text was empty/);
});

test("local OCR fails clearly when too little text is extracted", () => {
  assert.throws(() => parseOcrPayload('{"lines":[{"text":"Q"}]}'), /could not extract enough question text/);
  for (const line of [null, { text: {} }, { text: ["Invalid line"] }]) {
    assert.throws(() => parseOcrPayload(JSON.stringify({ lines: [line] })), /invalid text line/);
  }
});

test("compact letter labels preserve decimal values and spaces in code", () => {
  const parsed = context(["Which result?", "A.3.14", "B.3.15", 'C."a  b"']);
  assert.deepEqual(parsed.options.map((option) => option.text), ["3.14", "3.15", '"a  b"']);
});

test("the image answer preserves signs, punctuation, letter case and superscripts", () => {
  for (const [label, text, ocr] of [
    ["3", "3.14", "3.14"], ["3", "3 - 1", "3 - 1"], ["A", "A.B", "A.B"],
    ["A", "A - A", "A - A"], ["A", "C++", "C"], ["A", "C#", "C"], ["A", "x > y", "x < y"],
    ["A", "-3.14", "3.14"], ["A", "x²", "x2"], ["A", "X", "x"]
  ]) {
    const choices = label === "3" ? ["1. One", "2. Two", "3. " + ocr] : ["A. " + ocr, "B. Two"];
    const parsed = context(["Which expression?", ...choices]);
    const answer = { questionText: "", label, text, confidence: 1, raw: "{}" };
    const resolved = reconcileAnswer(answer, parsed, { authority: "vision-image" });
    assert.equal(resolved.questionText, "Which expression?");
    assert.equal(resolved.text, text);
    assert.equal(formatAnswer(resolved), label + " — " + text);
    assert.equal(Boolean(resolved.needsReview), text !== ocr);
    if (text !== ocr) {
      assert.throws(() => reconcileAnswer(answer, parsed, { authority: "ocr-text", finalAttempt: true }), AnswerResolutionError);
    }
  }
  const arithmetic = reconcileAnswer({ questionText: "Expression?", label: "", text: "5 - 5", confidence: .9, raw: "{}" }, context(["Write an expression."]));
  assert.equal(formatAnswer(arithmetic), "5 - 5");
});

test("a missing OCR choice cannot shift an image answer to another label", () => {
  const parsed = context(["What color?", "A. Red", "B. Blue"]);
  const answer = { questionText: "", label: "C", text: "Blue", confidence: .95, raw: "{}" };
  const resolved = reconcileAnswer(answer, parsed, { authority: "vision-image" });
  assert.equal(formatAnswer(resolved), "C — Blue");
  assert.equal(resolved.needsReview, true);
});

test("the question does not become an ordinal when its style matches the cards", () => {
  const lines = ["Which color?", "Red", "Blue", "Green", "White"].map((text, index) => ({
    text, confidence: .99, x: .25, y: .8 - index * .07, width: .6, height: .025
  }));
  const parsed = parseOcrPayload(JSON.stringify({ lines }));
  assert.equal(parsed.questionText, "Which color?");
  assert.deepEqual(parsed.orderedOptions?.map((option) => option.text), ["Red", "Blue", "Green", "White"]);
  const result = reconcileAnswer({ questionText: "", label: "2", text: "Blue", confidence: 1, raw: "{}" }, parsed, { authority: "ocr-text" });
  assert.equal(formatAnswer(result), "2 — Blue");
  assert.equal(result.needsReview, undefined);
});

test("OCR can use underscores as separators only in a consistent sequence", () => {
  for (const lines of [
    ["What is 2 + 2?", "A. 3", "B. 4", "C_ 5"],
    ["Choose a language", "A_ C", "B_ C++", "C_ C#"],
    ["Сколько будет 3 + 4?", "1. 6", "2. 7", "3_ 8"],
    ["What is 2 + 2? A. 3 B. 4 C_ 5"]
  ]) {
    const parsed = context(lines);
    assert.equal(parsed.options.length, 3);
    assert.equal(parsed.options[2].text, lines.at(-1)?.split(" ").at(-1));
  }
  for (const lines of [
    ["Read this code", "A_Value", "B_Result", "C_Output"],
    ["Read these names", "A_ Value", "B_ Result"],
    ["Calculate", "1.25", "2.50", "3.75"],
    ["Read this code", "A. Red", "B. Green", "C_OUTPUT"]
  ]) {
    const parsed = context(lines);
    assert.equal(parsed.options.length, lines[1] === "A. Red" ? 2 : 0);
  }
});

test("a complete series can use Cyrillic forms of Latin labels without changing code or symbols", () => {
  const parsed = context(["Which comparison?", "А. x < y", "В. x > y", "С. x = y"]);
  assert.deepEqual(parsed.options.map((option) => option.label), ["А", "В", "С"]);
  const answer = { questionText: "", label: "B", text: "x > y", confidence: .9, raw: "{}" };
  assert.equal(formatAnswer(reconcileAnswer(answer, parsed)), "B — x > y");
  const russian = context(["Что больше?", "А. x < y", "Б. x = y", "В. x > y"]);
  assert.throws(() => reconcileAnswer(answer, russian), AnswerResolutionError);
  assert.equal(formatAnswer(reconcileAnswer({ ...answer, label: "В" }, russian)), "В — x > y");
});

test("a two-column grid requires aligned rows and all four printed labels", () => {
  const line = (text: string, x: number, y: number) => ({ text, x, y, confidence: 1, width: .18, height: .04 });
  const lines = [
    line("What is the result?", .08, .86), line("А. 2 + 2", .08, .76), line("C. 4 + 4", .08, .65),
    line("В. 3 + 3", .35, .76), line("D. 5 + 5", .37, .65)
  ];
  const parsed = parseOcrPayload(JSON.stringify({ lines }));
  assert.equal(parsed.questionText, "What is the result?");
  assert.deepEqual(parsed.options.map((option) => option.text), ["2 + 2", "3 + 3", "4 + 4", "5 + 5"]);
  lines[4].y = .22;
  assert.equal(parseOcrPayload(JSON.stringify({ lines })).options.length, 0);
});

test("an em dash can be part of the actual choice", () => {
  const snapshot = context(["Which expression?", "A. 4", "B. 4 — 4"]);
  for (const authority of ["ocr-text", "vision-image"] as const) {
    const reply = reconcileAnswer({ questionText: "Which expression?", label: "B", text: "4 — 4", confidence: .9, raw: "" }, snapshot, { authority });
    assert.equal(reply.text, "4 — 4");
    assert.equal(formatAnswer(reply), "B — 4 — 4");
  }
});

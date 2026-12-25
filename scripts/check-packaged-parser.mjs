import assert from "node:assert/strict";

// Call this only after the parser bytes match the local build.
export function checkPackagedParser({ parseOcrPayload, reconcileAnswer, formatAnswer, AnswerResolutionError }) {
  const line = (text, x, y, height = .026) => ({ text, confidence: .98, x, y, width: .62, height });
  const unlabeledNoise = parseOcrPayload(JSON.stringify({ lines: [
    line("00:47 remaining", .82, .92, .02), line("Build 2026.07", .04, .10, .018), line("Snapshot isolation question", .25, .78, .035),
    line("Dirty reads", .25, .66), line("Write skew", .25, .59), line("Repeatable reads", .25, .52), line("Phantom cleanup", .25, .45),
    line("1. Navigation", .03, .84, .018), line("2. Progress", .82, .30, .018), line("3. Footer", .05, .05, .018)
  ] }));
  if (unlabeledNoise.options.length !== 0 || unlabeledNoise.orderedOptions?.length !== 4 || unlabeledNoise.orderedOptions[1]?.text !== "Write skew") throw new Error("Packaged parser failed clock/build/scattered-noise snapshot isolation");
  const scattered = parseOcrPayload(JSON.stringify({ lines: [line("Coherent question tail", .25, .8), line("1. Nav", .02, .7), line("2. Status", .8, .4), line("3. Footer", .12, .1)] }));
  if (scattered.options.length || scattered.orderedOptions?.length) throw new Error("Packaged parser treated unrelated sequential UI noise as choices");
  for (const visible of [["A. one", "B. two", "C. three"], ["1. one", "2. two", "3. three"]]) {
    const parsed = parseOcrPayload(JSON.stringify({ lines: [line("Visible labels question", .2, .9), ...visible.map((text, index) => line(text, .2, .75 - index * .08))] }));
    if (parsed.options.length !== 3 || parsed.questionText !== "Visible labels question" || parsed.questionText.includes("three")) throw new Error("Packaged parser lost coherent visible labels or retained the choice tail in the query");
  }
  const authorityContext = parseOcrPayload(JSON.stringify({ lines: [line("Authority question", .24, .82, .035), line("First", .25, .66), line("Second", .25, .59), line("Exact chosen wording", .25, .52), line("Fourth", .25, .45)] }));
  const contradictoryCompletion = { questionText: "Q", label: "2", text: "Exact chosen wording", confidence: .9, raw: "{}" };
  const visionAnswer = reconcileAnswer(contradictoryCompletion, authorityContext, { authority: "vision-image" });
  if (formatAnswer(visionAnswer) !== "2 — Exact chosen wording" || !visionAnswer.needsReview) throw new Error("The parser did not flag conflicting vision and OCR choices.");
  for (const finalAttempt of [false, true]) {
    assert.throws(() => reconcileAnswer(contradictoryCompletion, authorityContext, { authority: "ocr-text", finalAttempt }), AnswerResolutionError);
  }
  const missingLabel = reconcileAnswer({ ...contradictoryCompletion, label: "" }, authorityContext, { authority: "ocr-text" });
  assert.equal(formatAnswer(missingLabel), "3 — Exact chosen wording");
}

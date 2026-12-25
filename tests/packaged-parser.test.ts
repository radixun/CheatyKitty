import assert from "node:assert/strict";
import test from "node:test";
import * as parser from "../src/question-options";
import { checkPackagedParser } from "../scripts/check-packaged-parser.mjs";

test("the package check detects a missing image warning and an accepted OCR conflict", () => {
  assert.doesNotThrow(() => checkPackagedParser(parser));
  assert.throws(() => checkPackagedParser({
    ...parser,
    reconcileAnswer: (answer: unknown) => answer
  }), /did not flag/);
  assert.throws(() => checkPackagedParser({
    ...parser,
    reconcileAnswer: (answer: object) => ({ ...answer, needsReview: true })
  }), assert.AssertionError);
});

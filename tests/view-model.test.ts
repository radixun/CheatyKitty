import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { toViewModel, compactMessage, displayAnswer } = require("../src/renderer/view-model.js") as { toViewModel: (state: Record<string, unknown>) => any; compactMessage: (value: unknown, maximumLength?: number) => string; displayAnswer: (answer: Record<string, unknown>) => string };

test("the selected provider, input and exact model stay available throughout a run", () => {
  const provider = "OpenCode Go";
  const model = "team/Example-Model-v2";
  const answer = { questionText: "Which color?", label: "C", text: "Blue" };
  const states = [
    { kind: "ready" }, { kind: "capturing" }, { kind: "thinking", retainedAnswer: answer },
    { kind: "answer", answer }, { kind: "cancelled" }, { kind: "error", message: "Failed", retainedAnswer: answer }
  ];
  for (const inputMode of ["OCR text", "Image + OCR", "Image possible"]) {
    for (const state of states) {
      const view = toViewModel({ ...state, provider, model, inputMode });
      assert.equal(view.provider, provider);
      assert.equal(view.model, model);
      assert.equal(view.inputMode, inputMode);
    }
  }
  const unknown = toViewModel({ kind: "ready" });
  assert.equal(unknown.provider, "Provider not set");
  assert.equal(unknown.inputMode, "Input unknown");
  assert.equal(unknown.model, "Model not set");
});

test("busy capture retains old question and answer and overlays recognition only", () => {
  const previous = toViewModel({ kind: "answer", model: "5.6 Sol · Medium", answer: { questionText: "Old question", label: "C", text: "Old answer", confidence: .8 } });
  const retainedAnswer = { questionText: "Old question", label: "C", text: "Old answer", confidence: .8 };
  const busy = toViewModel({ kind: "capturing", model: "5.6 Sol · Medium", retainedAnswer });
  assert.match(previous.question.text, /Old question/);
  assert.match(previous.answer.text, /Old answer/);
  assert.equal(busy.question.status, "Recognizing new…");
  assert.equal(busy.answer.status, "Previous answer");
  assert.equal(busy.question.busy, true);
  assert.equal(busy.answer.busy, false);
  assert.match(`${busy.question.text} ${busy.answer.text}`, /Old question.*Old answer/);
  assert.equal(busy.question.retained, true);
});

test("thinking begins recognition and solving only after capture", () => {
  const thinking = toViewModel({ kind: "thinking", model: "gpt-5.6-sol" });
  assert.equal(thinking.question.status, "Recognizing question…");
  assert.equal(thinking.answer.status, "Solving…");
  assert.equal(thinking.question.busy, true);
  assert.equal(thinking.answer.busy, true);
});

test("very long main errors preserve useful beginning and ending without breaking workArea layout", () => {
  const raw = `START ${"diagnostic ".repeat(100)} END`;
  const compact = compactMessage(raw, 160);
  assert.ok(compact.length <= 160);
  assert.match(compact, /^START/);
  assert.match(compact, /END$/);
  assert.match(compact, /details omitted/);
  const error = toViewModel({ kind: "error", model: "Default", message: raw });
  assert.ok(error.question.text.length <= 420);
});

test("result shows recognized question and selected answer without reason", () => {
  const result = toViewModel({ kind: "answer", model: "Default — 5.6 Luna · Medium", answer: { questionText: "What is 2 + 2?", label: "B", text: "4", confidence: 1, reason: "legacy" } });
  assert.equal(result.question.text, "What is 2 + 2?");
  assert.equal(result.answer.text, "B — 4");
  assert.doesNotMatch(JSON.stringify(result), /legacy|reason/i);
});

test("error and cancellation populate both columns without stale result", () => {
  const error = toViewModel({ kind: "error", model: "Default", message: "Codex unavailable" });
  const cancelled = toViewModel({ kind: "cancelled", model: "Default" });
  assert.equal(error.question.status, "Error");
  assert.equal(error.answer.status, "Error");
  assert.equal(cancelled.question.status, "Cancelled");
  assert.equal(cancelled.answer.status, "Cancelled");
});

test("answer-only error exposes actionable root cause instead of the generic answer failure", () => {
  const message = "Spark needs readable local OCR. Try a larger capture area or clearer text.";
  const empty = toViewModel({ kind: "error", model: "Spark", message, resultLayout: "answer-only" });
  assert.equal(empty.answer.text, message);
  assert.doesNotMatch(empty.answer.text, /Could not solve this capture/);
  const retained = toViewModel({ kind: "error", model: "Spark", message, resultLayout: "answer-only", retainedAnswer: { questionText: "Old Q", label: "A", text: "Old A", confidence: 1 } });
  assert.equal(retained.answer.text, "A — Old A");
  assert.match(retained.notice, /Spark needs readable local OCR/);
});

test("error and cancellation retain the last successful result", () => {
  const retainedAnswer = { questionText: "Stable question", label: "A", text: "Stable answer", confidence: .9 };
  for (const state of [{ kind: "error", message: "timeout" }, { kind: "cancelled" }]) {
    const view = toViewModel({ ...state, retainedAnswer, model: "Default" });
    assert.equal(view.question.text, "Stable question");
    assert.equal(view.answer.text, "A — Stable answer");
  }
});

test("both layouts keep the previous answer and show the cause of the new error", () => {
  const retainedAnswer = { questionText: "Previous question", label: "B", text: "Blue", confidence: .9 };
  const message = "Screen Recording is off. Allow Screen Recording and restart the app.";
  for (const resultLayout of ["question-answer", "answer-only"]) {
    for (const mode of ["manual", "auto"]) {
      const view = toViewModel({ kind: "error", mode, resultLayout, message, retainedAnswer, autoActive: false, shortcut: "⌘⇧Space" });
      assert.equal(view.question.text, retainedAnswer.questionText);
      assert.equal(view.answer.text, "B — Blue");
      assert.equal(view.answer.retained, true);
      assert.equal(view.notice, "New run failed. " + message);
      assert.equal(view.answer.status, "");
      assert.equal(view.question.status, "");
      assert.ok(view.announcement.includes(message));
      assert.doesNotMatch(view.announcement, /Previous question|Blue/);
      assert.equal(view.shortcut, mode === "auto" ? "Auto · paused after error" : "⌘⇧Space · retry");
    }
  }
});

test("paused Auto does not promise another capture after a result or cancellation", () => {
  const answer = { questionText: "Which color?", label: "B", text: "Blue", confidence: .9 };
  const states = [
    { kind: "answer", answer }, { kind: "cancelled" }, { kind: "cancelled", retainedAnswer: answer },
    { kind: "ready", retainedAnswer: answer }, { kind: "ready" }
  ];
  for (const state of states) {
    const options = { ...state, mode: "auto", autoIntervalSeconds: 7 };
    const paused = toViewModel({ ...options, autoActive: false });
    assert.equal(paused.mode, "Auto · paused");
    assert.equal(paused.shortcut, "Auto · paused");
    if (state.kind === "ready" && !state.retainedAnswer) {
      assert.match(paused.question.text, /Start Auto/);
      assert.doesNotMatch(paused.question.text, /every|interval|7 seconds/i);
    }
    const active = toViewModel({ ...options, autoActive: true });
    assert.equal(active.mode, "Auto · active");
    assert.equal(active.shortcut, "Auto · next capture in 7 s");
  }
});

test("the one-column layout shows a cancellation beside the previous answer", () => {
  const retainedAnswer = { questionText: "Previous question", label: "B", text: "Blue", confidence: .9 };
  const view = toViewModel({ kind: "cancelled", retainedAnswer, resultLayout: "answer-only" });
  assert.equal(view.answer.text, "B — Blue");
  assert.equal(view.answer.retained, true);
  assert.match(view.notice, /cancelled/i);
  assert.match(view.announcement, /cancelled/i);
});

test("answer-only preserves full Q/A in state while selecting one-column layout", () => {
  const answer = { questionText: "Internally retained question", label: "D", text: "A long answer", confidence: .7 };
  const view = toViewModel({ kind: "answer", answer, resultLayout: "answer-only" });
  assert.equal(view.layout, "answer-only");
  assert.equal(view.question.text, answer.questionText);
  assert.equal(view.answer.text, "D — A long answer");
});

test("answer-only capturing overlays visible Answer while preserving the retained result", () => {
  const retainedAnswer = { questionText: "Stable question", label: "B", text: "Stable answer", confidence: .8 };
  const view = toViewModel({ kind: "capturing", retainedAnswer, resultLayout: "answer-only" });
  assert.equal(view.answer.text, "B — Stable answer");
  assert.equal(view.answer.busy, true);
  assert.equal(view.answer.status, "");
  assert.equal(view.answer.retained, true);
  assert.equal(view.answer.progress, "Solving new answer…");
  assert.deepEqual([view.answer.status, view.answer.progress].filter(Boolean), ["Solving new answer…"]);
});

test("answer-only thinking exposes one visible solving progress string", () => {
  const retainedAnswer = { questionText: "Stable question", label: "B", text: "Stable answer", confidence: .8 };
  const view = toViewModel({ kind: "thinking", retainedAnswer, resultLayout: "answer-only" });
  assert.equal(view.answer.status, "");
  assert.equal(view.answer.progress, "Solving new answer…");
  assert.equal([view.answer.status, view.answer.progress].filter((value) => value === "Solving new answer…").length, 1);
});

test("answer-only without a retained result uses the same single solving phase in Capturing and Thinking", () => {
  for (const kind of ["capturing", "thinking"] as const) {
    const view = toViewModel({ kind, resultLayout: "answer-only" });
    assert.equal(view.answer.status, "");
    assert.deepEqual([view.answer.status, view.answer.progress].filter(Boolean), ["Solving new answer…"]);
  }
});

test("display formatter keeps expressions and punctuation intact", () => {
  assert.equal(displayAnswer({ label: "B", text: "4 — 4" }), "B — 4 — 4");
  assert.equal(displayAnswer({ label: "answer", text: "answer" }), "answer");
  assert.equal(displayAnswer({ label: "B", text: "5 - 5" }), "B — 5 - 5");
  assert.equal(displayAnswer({ label: "A", text: "a" }), "A — a");
  assert.equal(displayAnswer({ label: "B", text: "x — X" }), "B — x — X");
});

test("both layouts flag a conflict without a confidence percentage", () => {
  const answer = { questionText: "What color?", label: "C", text: "Blue", confidence: .99, needsReview: true };
  for (const resultLayout of ["question-answer", "answer-only"]) {
    const view = toViewModel({ kind: "answer", answer, resultLayout });
    assert.equal(view.answer.text, "C — Blue");
    assert.equal(view.answer.status, "Check answer");
    assert.match(view.reviewHint, /Compare the answer/);
    assert.equal(view.announcement, "Check answer. " + view.reviewHint + " C, Blue");
    assert.doesNotMatch(view.announcement, /selected|99%/i);
    const accepted = toViewModel({ kind: "answer", answer: { ...answer, needsReview: false }, resultLayout });
    assert.match(accepted.announcement, /^New answer selected/);
    assert.equal(accepted.reviewHint, "");
  }
});

test("dedicated live announcement is concise and never repeats retained Q/A on failure", () => {
  const retainedAnswer = { questionText: "SECRET OLD QUESTION", label: "D", text: "SECRET OLD ANSWER", confidence: .7 };
  const view = toViewModel({ kind: "error", message: `START ${"diagnostic ".repeat(100)} END`, retainedAnswer });
  assert.match(view.announcement, /^New run failed\. START/);
  assert.match(view.announcement, /END$/);
  assert.ok(view.announcement.length <= 196);
  assert.doesNotMatch(view.announcement, /SECRET OLD/);
  assert.match(view.notice, /^New run failed\. START/);
  assert.match(view.notice, /END$/);
  assert.ok(view.notice.length <= 256);
  assert.doesNotMatch(view.notice, /SECRET OLD/);
});

test("retained Manual and Auto progress never changes the saved Q/A content", () => {
  const retainedAnswer = { questionText: "Readable question", label: "C", text: "Readable answer", confidence: .9 };
  for (const mode of ["manual", "auto"]) {
    for (const kind of ["capturing", "thinking"]) {
      const view = toViewModel({ kind, mode, autoActive: mode === "auto", retainedAnswer, resultLayout: "question-answer" });
      assert.equal(view.question.text, retainedAnswer.questionText);
      assert.equal(view.answer.text, "C — Readable answer");
      assert.equal(view.question.retained, true);
      assert.equal(view.answer.retained, true);
    }
  }
});

test("cancellation distinguishes local work from a request that could already be sent", () => {
  for (const resultLayout of ["answer-only", "question-answer"]) {
    for (const retainedAnswer of [undefined, { questionText: "Question?", label: "B", text: "Blue" }]) {
      for (const requestStarted of [false, true]) {
        const view = toViewModel({ kind: "cancelled", provider: "OpenCode Go", requestStarted, resultLayout, retainedAnswer });
        const expected = requestStarted ? /may have received/ : /before sending/;
        assert.match(view.announcement, expected);
        assert.match(view.announcement, /OpenCode Go/);
        assert.doesNotMatch(view.announcement, /Codex/);
        const visibleMessage = retainedAnswer ? view.notice : view.answer.text;
        assert.match(visibleMessage, expected);
        assert.match(visibleMessage, /OpenCode Go/);
      }
    }
  }
});

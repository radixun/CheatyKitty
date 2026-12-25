(function expose(root, factory) {
  const value = factory();
  if (typeof module === "object" && module.exports) module.exports = value;
  else root.CheatyKittyViewModel = value;
})(typeof globalThis !== "undefined" ? globalThis : this, function create() {
  function column(status, text, busy, retained = false, progress = "") { return { status, text, busy, retained, progress }; }
  function compactMessage(value, maximumLength = 420) {
    const text = String(value || "Unknown error").replace(/\s+/g, " ").trim();
    if (text.length <= maximumLength) return text;
    const marker = " … [details omitted] … "; const available = maximumLength - marker.length;
    return `${text.slice(0, Math.ceil(available * .58))}${marker}${text.slice(-Math.floor(available * .42))}`;
  }
  function displayAnswer(answer) {
    const label = String(answer.label || "").trim(); const text = String(answer.text || "").trim();
    return label && label !== text ? `${label} — ${text || "No answer returned."}` : (text || "No answer returned.");
  }
  function answerColumns(answer, questionStatus = "Recognized", answerStatus) {
    const selected = displayAnswer(answer);
    const status = answer.needsReview ? "Check answer" : answer.confidence == null ? "Selected" : `Selected · ${Math.round(answer.confidence * 100)}%`;
    return {
      question: column(questionStatus, answer.questionText || "Question text was not returned.", false),
      answer: column(answerStatus ?? status, selected || "No answer returned.", false)
    };
  }
  function toViewModel(state) {
    const provider = state.provider?.trim();
    const route = {
      provider: provider || "Provider not set",
      inputMode: state.inputMode?.trim() || "Input unknown",
      model: state.model?.trim() || "Model not set"
    };
    const manual = state.mode !== "auto";
    const shortcut = state.shortcut || "shortcut";
    const interval = Number.isFinite(state.autoIntervalSeconds) ? state.autoIntervalSeconds : 5;
    const mode = manual ? "Manual" : state.autoActive ? "Auto · active" : "Auto · paused";
    const action = (manualAction, autoAction) => manual ? `${shortcut} · ${manualAction}` : `Auto · ${autoAction}`;
    const layout = state.resultLayout || "question-answer";
    const cancellation = state.requestStarted
      ? `Cancelled locally. ${provider || "The provider"} may have received the request.`
      : `Cancelled before sending to ${provider || "the provider"}.`;
    if (state.kind === "capturing") {
      if (state.retainedAnswer) { const retained = answerColumns(state.retainedAnswer, "Recognizing new…", "Previous answer"); retained.question.busy = true; retained.question.progress = "Capturing new question…"; retained.question.retained = true; retained.answer.retained = true; if (layout === "answer-only") { retained.answer.status = ""; retained.answer.busy = true; retained.answer.progress = "Solving new answer…"; } return { ...route, ...retained, layout, mode, shortcut: action("cancel", "capture in progress"), announcement: "Capturing screen for a new answer." }; }
      return { ...route, question: column("Capturing screen…", "Preparing the new capture…", true, false, "Capturing new question…"), answer: column(layout === "answer-only" ? "" : "Waiting", "Solving starts after capture completes.", layout === "answer-only", false, layout === "answer-only" ? "Solving new answer…" : "Capturing new question…"), layout, mode, shortcut: action("cancel", "capture in progress"), announcement: "Capturing screen for a new answer." };
    }
    if (state.kind === "thinking") {
      if (state.retainedAnswer) { const retained = answerColumns(state.retainedAnswer, "Recognizing new…", layout === "answer-only" ? "" : "Solving new…"); retained.question.busy = true; retained.question.progress = "Recognizing new question…"; retained.answer.busy = true; retained.answer.progress = "Solving new answer…"; retained.question.retained = true; retained.answer.retained = true; return { ...route, ...retained, layout, mode, shortcut: action("cancel", "capture in progress"), announcement: "Recognizing the question and solving a new answer." }; }
      return { ...route, question: column("Recognizing question…", "Reading the new capture…", true, false, "Recognizing new question…"), answer: column(layout === "answer-only" ? "" : "Solving…", "Selecting the best visible answer…", true, false, "Solving new answer…"), layout, mode, shortcut: action("cancel", "capture in progress"), announcement: "Recognizing the question and solving a new answer." };
    }
    if (state.kind === "answer") {
      const reviewHint = state.answer.needsReview ? "Compare the answer with the question on screen." : "";
      const result = [state.answer.label, state.answer.text].filter(Boolean).join(", ");
      return {
        ...route, ...answerColumns(state.answer), layout, mode, reviewHint,
        shortcut: action("capture again", state.autoActive ? `next capture in ${interval} s` : "paused"),
        announcement: `${reviewHint ? "Check answer. " + reviewHint : "New answer selected."} ${compactMessage(result, 180)}`
      };
    }
    if (state.retainedAnswer && (state.kind === "cancelled" || state.kind === "error" || state.kind === "ready")) {
      const failed = state.kind === "error";
      const cancelled = state.kind === "cancelled";
      const notice = failed ? `New run failed. ${compactMessage(state.message, 240)}` : cancelled ? cancellation : "";
      const retained = notice ? answerColumns(state.retainedAnswer, "", "") : answerColumns(state.retainedAnswer, "Recognized", "Previous answer");
      retained.question.retained = true;
      retained.answer.retained = true;
      return {
        ...route, ...retained, layout, mode, notice,
        shortcut: failed ? action("retry", "paused after error") : action(cancelled ? "retry" : "capture", state.autoActive ? `next capture in ${interval} s` : "paused"),
        announcement: failed ? `New run failed. ${compactMessage(state.message, 180)}` : cancelled ? `${cancellation} Previous answer kept.` : "Ready."
      };
    }
    if (state.kind === "cancelled") return { ...route, question: column("Cancelled", "Capture cancelled.", false), answer: column("Cancelled", cancellation, false), layout, mode, shortcut: action("retry", state.autoActive ? `next capture in ${interval} s` : "paused"), announcement: cancellation };
    if (state.kind === "error") return { ...route, question: column("Error", compactMessage(state.message), false), answer: column("Error", layout === "answer-only" ? compactMessage(state.message) : "Could not solve this capture.", false), layout, mode, shortcut: action("retry", "paused after error"), announcement: `Capture failed. ${compactMessage(state.message, 180)}` };
    return { ...route, question: column("Ready", state.detail || (manual ? `Press ${shortcut} to capture.` : state.autoActive ? `Auto capture is on. The interval is ${interval} seconds.` : "Select Start Auto to capture this display."), false), answer: column("Waiting", "The selected answer will appear here.", false), layout, mode, shortcut: action("capture", state.autoActive ? `next capture in ${interval} s` : "paused"), announcement: "Ready." };
  }
  return { toViewModel, compactMessage, displayAnswer };
});

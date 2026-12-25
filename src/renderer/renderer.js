const api = window.cheatykitty;
const $ = (id) => document.getElementById(id);
const autoToggle = $("autoToggle");
const columns = $("resultColumns");
const notice = $("runNotice");
const reviewHint = $("reviewHint");
let autoActive = false;

api.onOpacity((opacity) => document.documentElement.style.setProperty("--overlay-opacity", String(opacity)));

function setState(state) {
  const view = window.CheatyKittyViewModel.toViewModel(state);
  document.body.dataset.state = state.kind;
  document.body.dataset.layout = view.layout;
  $("modelReadout").textContent = view.model;
  $("modelReadout").title = view.model;
  $("providerReadout").textContent = view.provider;
  $("inputReadout").textContent = view.inputMode;
  $("requestRoute").title = [view.provider, view.model, view.inputMode].join(" · ");
  $("modeReadout").textContent = view.mode;
  autoActive = state.autoActive === true;
  autoToggle.hidden = state.mode !== "auto";
  $("modeReadout").hidden = !autoToggle.hidden;
  autoToggle.disabled = !!state.settingsOpen;
  autoToggle.textContent = autoActive ? "Pause Auto" : "Start Auto";
  autoToggle.title = autoToggle.disabled ? "Close Settings first" : autoActive ? "Stop capture on the selected display" : "Capture the display with this panel";
  notice.textContent = view.notice || "";
  notice.hidden = !view.notice;
  reviewHint.textContent = view.reviewHint || "";
  reviewHint.hidden = !view.reviewHint;
  if (view.reviewHint || view.notice) $("answerColumn").setAttribute("aria-describedby", view.reviewHint ? "reviewHint" : "runNotice");
  else $("answerColumn").removeAttribute("aria-describedby");
  $("questionLabel").textContent = view.notice ? "Previous question" : "Question";
  $("questionStatus").textContent = view.question.status;
  $("questionText").textContent = view.question.text;
  $("questionProgress").classList.toggle("hidden", !view.question.busy);
  $("questionProgress").classList.toggle("retained-progress", view.question.busy && view.question.retained);
  $("questionProgressText").textContent = view.question.progress;
  $("answerStatus").textContent = view.answer.status;
  $("answerText").textContent = view.answer.text;
  $("answerProgress").classList.toggle("hidden", !view.answer.busy);
  $("answerProgress").classList.toggle("retained-progress", view.answer.busy && view.answer.retained);
  $("answerProgressText").textContent = view.answer.progress;
  const answerOnly = view.layout === "answer-only";
  $("answerLabel").textContent = view.answer.retained && view.answer.status !== "Previous answer" ? "Previous answer" : "Answer";
  $("questionColumn").hidden = answerOnly;
  $("questionColumn").setAttribute("aria-hidden", String(answerOnly));
  $("shortcutHint").textContent = view.shortcut;
  $("shortcutHint").title = view.shortcut;
  const busy = view.question.busy || view.answer.busy;
  $("resultColumns").setAttribute("aria-busy", String(busy));
  $("runStatus").textContent = view.announcement;
  if (view.notice || state.kind === "error" || state.kind === "answer") columns.scrollTop = 0;
  requestAnimationFrame(async () => {
    const height = Math.max(234, ...Array.from(columns.querySelectorAll(".result-text"), (p) =>
      notice.offsetHeight + p.offsetTop + p.offsetHeight + parseFloat(getComputedStyle(p.parentElement).paddingBottom)));
    const chromeHeight = document.querySelector(".main-panel").offsetHeight - columns.offsetHeight;
    await api.resizeMain(height + chromeHeight);
    reportHitRegions();
  });
}

const settingsButton = $("settingsButton");
function reportHitRegions() {
  const rect = (element) => { const bounds = element.getBoundingClientRect(); return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }; };
  const canScroll = columns.scrollHeight > columns.clientHeight;
  columns.tabIndex = canScroll ? 0 : -1;
  try {
    api.setHitRegions({
      drag: rect($("dragRegion")), settings: rect(settingsButton), quit: rect($("quitButton")),
      ...(!autoToggle.hidden && { auto: rect(autoToggle) }),
      ...(canScroll && { scroll: rect(columns) })
    });
  }
  catch { api.clearHitRegions(); }
}
settingsButton.addEventListener("click", () => api.openSettings());
autoToggle.addEventListener("click", () => api.setAutoActive(!autoActive));
$("quitButton").addEventListener("click", () => api.quit());
window.addEventListener("error", () => api.clearHitRegions());
window.addEventListener("unhandledrejection", () => api.clearHitRegions());
document.addEventListener("visibilitychange", () => { if (document.hidden) api.clearHitRegions(); else reportHitRegions(); });
const observer = new ResizeObserver(reportHitRegions);
observer.observe(document.querySelector(".titlebar"));
observer.observe(columns);
requestAnimationFrame(reportHitRegions);
api.onState(setState);

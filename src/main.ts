import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, safeStorage, screen } from "electron";
import { pathToFileURL } from "node:url";
import { ProviderStore } from "./provider-store";
import { ProviderService, directImageAllowed, validateModel } from "./provider-service";
import type { ProviderConnection, ProviderDraft } from "./provider-types";
import { CaptureSession, sameDisplay, sameRequest, verifyCaptureProof } from "./capture-session";
import { createHash } from "node:crypto";
import path from "node:path";
import { appendFile, writeFile } from "node:fs/promises";
import { inspectCodex, preflightCodex, runCodex, testCodex } from "./codex";
import { loadSettingsWithFallback, sanitizeOpacity, saveSettings } from "./settings";
import type { OverlayState, Settings } from "./types";
import { PointerRegionTracker, shouldIgnoreMainMouseEvents, type HitRegions, type PointerRegion, type RegionRect } from "./click-through";
import { AutoCaptureScheduler } from "./auto-scheduler";
import { shortcutLabel, stageShortcutRegistration, transactShortcutRegistration, validateHotkey } from "./hotkey";
import { DEFAULT_SETTINGS } from "./settings";
import { commitCurrentResult, isCompleteResult } from "./result-state";
import { listCodexModels, shouldAttachImage, type CatalogModel } from "./model-catalog";
import { modelLabel as selectedModelLabel } from "./model-options";
import { runCaptureHelper } from "./capture-process";

const UI_FEEDBACK_MS = 120;
let overlay: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let selectionWindow: BrowserWindow | null = null;
let currentSettings: Settings;
let providers: ProviderService;
let activeProvider: ProviderConnection | undefined;
let runInput: { id: number; image: boolean } | null = null;
const catalogs = new Map<string, CatalogModel[]>();
let overlayReady = false;
let settingsController: AbortController | null = null;
const pending = new Set<Promise<unknown>>();
const smoke = process.env.CHEATYKITTY_SMOKE === "1";
const proofDirectory = app.isPackaged && process.env.CHEATYKITTY_CAPTURE_PROOF_DIR;
const passiveLaunch = smoke || !!proofDirectory;
let lastState: OverlayState | null = null;
let pointerRegion: PointerRegion = "none";
let hitRegions: HitRegions | null = null;
let pointerPollTimer: NodeJS.Timeout | null = null;
const pointerTracker = new PointerRegionTracker();
let shortcutRegistered = false;
let registeredShortcut = "";
let startupShortcutError = "";
let saving = false;
const missingConnection = "Check your provider and input in Settings. Select a model and save settings before capture.";
let quitting = false;
let lastAnswer: import("./types").QaAnswer | null = null;
let shortcutRecordingSuspended = false;
const autoScheduler = new AutoCaptureScheduler(
  { setInterval: (callback, milliseconds) => setInterval(callback, milliseconds), clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout) },
  5_000,
  () => { if (session.autoActive && currentSettings.interactionMode === "auto") startQaFlow(); }
);
const session = new CaptureSession(autoScheduler);

function track<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  const remove = () => { pending.delete(promise); };
  promise.then(remove, remove);
  return promise;
}

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function writeHotkeyProof(event: string, detail: Record<string, unknown> = {}): void {
  const proofFile = process.env.CHEATYKITTY_HOTKEY_PROOF_FILE;
  if (!app.isPackaged || !proofFile) return;
  void appendFile(proofFile, `${JSON.stringify({ at: new Date().toISOString(), event, pid: process.pid, ...detail })}\n`).catch(() => undefined);
}

function boundedDigest(value: string): { characters: number; sha256: string } {
  return { characters: value.length, sha256: createHash("sha256").update(value).digest("hex") };
}

function diagnosticClass(error: unknown): string {
  const value = error instanceof Error ? error.name : typeof error;
  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : "RuntimeError";
}

function staticPath(file: string): string {
  return path.join(__dirname, "renderer", file);
}

function nativeHelperPath(file: string): string {
  const proofOverride = app.isPackaged && process.env.CHEATYKITTY_HOTKEY_PROOF_FILE
    ? file === "vision-ocr" ? process.env.CHEATYKITTY_OCR_PROOF_HELPER
      : file === "sck-capture" ? process.env.CHEATYKITTY_SCK_PROOF_HELPER : ""
    : "";
  if (proofOverride) return path.resolve(proofOverride);
  return app.isPackaged
    ? path.join(process.resourcesPath, "app.asar.unpacked", "dist", "native", file)
    : path.join(__dirname, "native", file);
}

function sendState(state: OverlayState): void {
  lastState = state;
  if (!overlayReady || !overlay || overlay.isDestroyed()) return;
  overlay.webContents.send("overlay:state", state);
}

function runtimeState() {
  const provider = currentSettings.providerId === "codex" ? "Codex CLI" : activeProvider?.name || "Connection unavailable";
  let inputMode = "Image possible";
  if (currentSettings.textOnly || !shouldAttachImage(currentSettings.model, [])) inputMode = "OCR text";
  else if (runInput && (session.current?.id === runInput.id || !session.current)) inputMode = runInput.image ? "Image + OCR" : "OCR text";
  else if (activeProvider) {
    const models = providers.cached(activeProvider.id);
    if (models || activeProvider.images === "text") inputMode = directImageAllowed(activeProvider, currentSettings.model, models ?? []) ? "Image + OCR" : "OCR text";
  }
  return { provider, inputMode, settingsOpen: !!settingsWindow || !!settingsController, mode: currentSettings.interactionMode, shortcut: shortcutLabel(registeredShortcut || currentSettings.manualShortcut), autoActive: session.autoActive, autoIntervalSeconds: currentSettings.autoIntervalSeconds, resultLayout: currentSettings.resultLayout } as const;
}

function retainedAnswer() { return lastAnswer ? { retainedAnswer: lastAnswer } : {}; }

function suspendShortcutForRecording(): { ok: boolean; message: string } {
  if (currentSettings.interactionMode !== "manual") return { ok: false, message: "Switch to Manual mode before recording a shortcut." };
  if (shortcutRecordingSuspended) return { ok: true, message: "Listening for a shortcut." };
  const accelerator = registeredShortcut || currentSettings.manualShortcut;
  const wasRegistered = shortcutRegistered;
  try {
    if (wasRegistered && registeredShortcut) globalShortcut.unregister(registeredShortcut);
    shortcutRegistered = false;
    shortcutRecordingSuspended = true;
    return { ok: true, message: `Listening. ${shortcutLabel(accelerator)} is temporarily paused.` };
  } catch (error) {
    shortcutRecordingSuspended = false;
    try { shortcutRegistered = wasRegistered && globalShortcut.register(accelerator, shortcutAction); }
    catch { shortcutRegistered = false; }
    return { ok: false, message: `Could not safely start recording: ${error instanceof Error ? error.message : String(error)}. ${shortcutRegistered ? `${shortcutLabel(accelerator)} remains active.` : "Use Retry to restore the saved shortcut."}` };
  }
}

function restoreShortcutAfterRecording(): { ok: boolean; message: string } {
  if (!shortcutRecordingSuspended) return shortcutRegistered
    ? { ok: true, message: `${shortcutLabel(registeredShortcut)} is active.` }
    : { ok: false, message: "The saved shortcut is not active. Use Retry." };
  shortcutRecordingSuspended = false;
  const accelerator = registeredShortcut || currentSettings.manualShortcut;
  if (currentSettings.interactionMode !== "manual") return { ok: true, message: "Manual shortcut remains inactive in Auto mode." };
  try {
    shortcutRegistered = globalShortcut.register(accelerator, shortcutAction);
    if (shortcutRegistered) {
      registeredShortcut = accelerator;
      startupShortcutError = "";
      return { ok: true, message: `${shortcutLabel(accelerator)} restored and active.` };
    }
    startupShortcutError = `Could not restore ${shortcutLabel(accelerator)}. Use Retry.`;
  } catch (error) {
    shortcutRegistered = false;
    startupShortcutError = `Could not restore ${shortcutLabel(accelerator)}: ${error instanceof Error ? error.message : String(error)}. Use Retry.`;
  }
  return { ok: false, message: startupShortcutError };
}

function modelLabel(settings = currentSettings): string {
  if (settings.providerId !== "codex") return settings.model || "Select a model";
  return selectedModelLabel(settings.model, settings.reasoningEffort, settings.fastMode);
}

function showReady(): void {
  const detail = currentSettings.interactionMode === "auto"
    ? session.autoActive ? `Auto capture is on. The interval is ${currentSettings.autoIntervalSeconds} seconds.`
      : "Select Start Auto to capture this display."
    : `Press ${shortcutLabel(registeredShortcut || currentSettings.manualShortcut)} to capture.`;
  sendState({ kind: "ready", detail, model: modelLabel(), ...retainedAnswer(), ...runtimeState() });
}

function updateStatus(): void {
  if (currentSettings.providerId !== "codex" && !activeProvider) {
    sendState({ kind: "error", shortcutError: true, message: missingConnection, model: modelLabel(), ...runtimeState() });
  } else if (startupShortcutError && !session.current) {
    sendState({ kind: "error", shortcutError: true, message: startupShortcutError, model: modelLabel(), ...retainedAnswer(), ...runtimeState() });
  } else if (!lastState || lastState.kind === "ready" || (lastState.kind === "error" && lastState.shortcutError)) showReady();
  else sendState({ ...lastState, ...runtimeState() });
}

function stopCapture(): void {
  session.stopAuto();
  cancelQaFlow();
  updateStatus();
}

function canCapture(): boolean {
  return !quitting && !saving && (currentSettings.providerId === "codex" || !!activeProvider) && !passiveLaunch && overlayReady && !!overlay && !overlay.isDestroyed()
    && overlay.isVisible() && !overlay.webContents.isCrashed();
}

function startQaFlow(): void {
  if (canCapture()) void track(runQaFlow());
  else stopCapture();
}

function showOverlayInactive(): void {
  if (!overlay || overlay.isDestroyed()) return;
  overlay.showInactive();
}

function applyOverlayOpacity(opacity = currentSettings?.overlayOpacity ?? 1): void {
  if (overlay && !overlay.isDestroyed()) overlay.webContents.send("overlay:opacity", sanitizeOpacity(opacity));
}

function applyClickThrough(): void {
  if (!overlay || overlay.isDestroyed()) return;
  const ignore = shouldIgnoreMainMouseEvents({
    pointerRegion
  });
  overlay.setIgnoreMouseEvents(ignore, ignore ? { forward: true } : undefined);
}

function setPointerRegion(region: PointerRegion): void {
  if (pointerRegion === region) return;
  pointerRegion = region;
  applyClickThrough();
}

function resetPointerRegions(): void {
  hitRegions = null;
  const update = pointerTracker.reset();
  if (update.changed || pointerRegion !== "none") setPointerRegion("none");
}

function pollPointerRegion(): void {
  try {
    if (!overlay || overlay.isDestroyed() || !overlay.isVisible() || !hitRegions) {
      const update = pointerTracker.reset();
      if (update.changed || pointerRegion !== "none") setPointerRegion("none");
      return;
    }
    const bounds = overlay.getBounds();
    const cursor = screen.getCursorScreenPoint();
    const update = pointerTracker.update(hitRegions, { x: cursor.x - bounds.x, y: cursor.y - bounds.y });
    if (update.changed || pointerRegion !== update.region) setPointerRegion(update.region);
  } catch {
    resetPointerRegions();
  }
}

function validRegion(value: unknown, width: number, height: number): RegionRect | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<RegionRect>;
  if (![candidate.x, candidate.y, candidate.width, candidate.height].every(Number.isFinite)) return null;
  const rect = { x: Number(candidate.x), y: Number(candidate.y), width: Number(candidate.width), height: Number(candidate.height) };
  if (rect.x < 0 || rect.y < 0 || rect.width < 1 || rect.height < 1 || rect.x + rect.width > width || rect.y + rect.height > height) return null;
  return rect;
}

function acceptHitRegions(value: unknown): void {
  if (!overlay || overlay.isDestroyed() || !value || typeof value !== "object") { resetPointerRegions(); return; }
  const [width, height] = overlay.getContentSize();
  const candidate = value as Partial<Record<keyof HitRegions, unknown>>;
  const drag = validRegion(candidate.drag, width, height);
  const settings = validRegion(candidate.settings, width, height);
  const quit = validRegion(candidate.quit, width, height);
  if (!drag || !settings || !quit) { resetPointerRegions(); return; }
  const auto = validRegion(candidate.auto, width, height);
  const scroll = validRegion(candidate.scroll, width, height);
  hitRegions = { drag, settings, quit, ...(auto && { auto }), ...(scroll && { scroll }) };
  pollPointerRegion();
}

function configurePrivacyWindow(window: BrowserWindow): void {
  window.setAlwaysOnTop(true, "screen-saver");
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  window.setContentProtection(true);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
}

function createOverlay(): BrowserWindow {
  const primary = screen.getPrimaryDisplay().workArea;
  const width = Math.min(640, Math.max(360, primary.width - 20));
  const height = Math.min(320, Math.max(240, primary.height - 20));
  const window = new BrowserWindow({
    width,
    height,
    x: primary.x + primary.width - width - 20,
    y: primary.y + 20,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    skipTaskbar: true,
    focusable: true,
    show: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  configurePrivacyWindow(window);
  window.loadFile(staticPath("index.html"));
  function lostOverlay(): void {
    overlayReady = false;
    resetPointerRegions();
    stopCapture();
  }
  window.webContents.on("render-process-gone", () => { lostOverlay(); app.quit(); });
  window.on("unresponsive", lostOverlay);
  window.on("responsive", () => { overlayReady = true; updateStatus(); });
  window.on("hide", stopCapture);
  window.on("closed", () => {
    lostOverlay();
    overlay = null;
    if (!quitting) app.quit();
  });
  window.once("ready-to-show", () => {
    overlayReady = true;
    applyOverlayOpacity();
    applyClickThrough();
    showOverlayInactive();
    updateStatus();
    if (smoke) {
      const file = process.env.CHEATYKITTY_SMOKE_READY_FILE;
      if (file) void track(writeFile(file, "ready", { flag: "wx", mode: 0o600 })).catch(() => app.exit(1));
      setTimeout(() => app.quit(), 350);
    }
    if (proofDirectory) void (async () => {
      try {
        await delay(600);
        const display = proofDisplay();
        const { image } = await captureDisplay(display);
        await writeFile(path.join(proofDirectory, "packaged-filtered.png"), image.toPNG());
        await writeFile(path.join(proofDirectory, "packaged-filtered.geometry.json"), JSON.stringify({ overlay: window.getBounds(), display: { bounds: display.bounds, scaleFactor: display.scaleFactor, id: display.id }, helperPIDExcluded: process.pid }, null, 2));
        window.setContentProtection(false);
        await writeFile(path.join(proofDirectory, "raw-control-ready.txt"), "Content protection disabled only after the production-path filtered capture.\n");
      } catch (error) {
        await writeFile(path.join(proofDirectory, "packaged-filtered.error.txt"), error instanceof Error ? error.stack ?? error.message : String(error));
      }
    })();
  });
  return window;
}

function openSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }
  session.setSettingsOpen(true);
  settingsController = new AbortController();
  updateStatus();
  setPointerRegion("none");
  const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = Math.min(520, Math.max(420, workArea.width - 20));
  const height = Math.min(860, Math.max(560, workArea.height - 20));
  const window = new BrowserWindow({
    width,
    height,
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    frame: false,
    transparent: false,
    backgroundColor: "#101010",
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    show: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  settingsWindow = window;
  configurePrivacyWindow(window);
  window.setOpacity(1);
  window.loadFile(staticPath("settings.html"));
  window.webContents.on("render-process-gone", () => { stopCapture(); window.close(); });
  window.on("unresponsive", () => { stopCapture(); restoreShortcutAfterRecording(); });
  window.once("ready-to-show", () => { window.show(); window.focus(); });
  window.on("close", event => {
    if (saving && !quitting && !window.webContents.isCrashed()) event.preventDefault();
  });
  window.on("closed", () => {
    restoreShortcutAfterRecording();
    settingsController?.abort();
    settingsController = null;
    settingsWindow = null;
    setPointerRegion("none");
    applyOverlayOpacity();
    applyClickThrough();
    session.setSettingsOpen(false);
    updateStatus();
  });
}

function proofDisplay(): Electron.Display {
  const expected = process.env.CHEATYKITTY_EXPECTED_DISPLAY_ID;
  const display = screen.getAllDisplays().find((item) => String(item.id) === expected);
  if (!display) throw new Error("The test display is unavailable.");
  return display;
}

function checkDisplay(display: Electron.Display): void {
  if (display.id <= 0 || !screen.getAllDisplays().some((item) => sameDisplay(display, item))) {
    throw new Error("The selected display changed. Select the display again.");
  }
}

async function captureDisplay(display: Electron.Display, signal?: AbortSignal) {
  checkDisplay(display);
  const executable = nativeHelperPath("sck-capture");
  const png = await runCaptureHelper(executable, [String(display.id), String(process.pid)], {
    timeoutMs: app.isPackaged && process.env.CHEATYKITTY_HOTKEY_PROOF_FILE && process.env.CHEATYKITTY_SCK_PROOF_TIMEOUT_MS
      ? Math.max(50, Math.min(20_000, Number(process.env.CHEATYKITTY_SCK_PROOF_TIMEOUT_MS) || 20_000)) : undefined,
    signal
  });
  const image = nativeImage.createFromBuffer(png);
  if (image.isEmpty()) throw new Error("ScreenCaptureKit returned no image. Allow Screen Recording for CheatyKitty in System Settings → Privacy & Security, then restart CheatyKitty.");
  return { image, png };
}

function selectArea(image: Electron.NativeImage, display: Electron.Display): Promise<Electron.NativeImage> {
  return new Promise((resolve, reject) => {
    const bounds = display.bounds;
    const window = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: false,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    selectionWindow = window;
    configurePrivacyWindow(window);
    let settled = false;
    const finish = (rect?: { x: number; y: number; width: number; height: number }) => {
      if (settled) return;
      settled = true;
      ipcMain.removeHandler("selection:complete");
      ipcMain.removeHandler("selection:cancel");
      if (rect && validRegion(rect, bounds.width, bounds.height) && rect.width >= 10 && rect.height >= 10) {
        const size = image.getSize();
        const scaleX = size.width / bounds.width;
        const scaleY = size.height / bounds.height;
        resolve(image.crop({
          x: Math.max(0, Math.round(rect.x * scaleX)),
          y: Math.max(0, Math.round(rect.y * scaleY)),
          width: Math.min(size.width, Math.round(rect.width * scaleX)),
          height: Math.min(size.height, Math.round(rect.height * scaleY))
        }));
      } else {
        session.cancel();
        reject(new Error("Area selection cancelled"));
      }
      if (!window.isDestroyed()) window.close();
      selectionWindow = null;
    };
    ipcMain.handle("selection:complete", (event, rect) => { if (fromWindow(event, window, "selection.html")) finish(rect); });
    ipcMain.handle("selection:cancel", (event) => { if (fromWindow(event, window, "selection.html")) finish(); });
    window.webContents.on("render-process-gone", () => finish());
    window.on("closed", () => finish());
    window.webContents.once("did-finish-load", () => {
      window.webContents.send("selection:image", { dataUrl: image.toDataURL() });
      window.show();
    });
    void window.loadFile(staticPath("selection.html")).catch(() => finish());
  });
}

async function runQaFlow(): Promise<void> {
  const manual = currentSettings.interactionMode === "manual";
  const forced = app.isPackaged && process.env.CHEATYKITTY_REQUIRE_CAPTURE_PROOF === "1";
  // Snapshot at the trigger, before the first asynchronous check.
  const source = manual ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) : undefined;
  const run = session.begin(currentSettings, source);
  if (!run) return;
  const { settings, controller: { signal }, id: runId } = run;
  const model = modelLabel(settings);
  let runPhase = "preflight";
  let requestStarted = false;
  try {
    const display = forced ? proofDisplay() : run.display;
    sendState({ kind: "capturing", model, ...retainedAnswer(), ...runtimeState() });
    const direct = settings.providerId !== "codex";
    const route = direct ? await providers.prepare(settings, signal) : undefined;
    const executable = direct ? undefined : await preflightCodex(settings.codexPath, undefined, undefined, undefined, signal);
    signal.throwIfAborted();
    let imageAttached = route?.imageAttached ?? false;
    if (executable && !settings.textOnly) {
      const cacheKey = catalogKey(executable);
      let models = catalogs.get(cacheKey);
      if (!models) {
        try {
          models = await listCodexModels(executable, signal);
          signal.throwIfAborted();
          catalogs.set(cacheKey, models);
        } catch {
          signal.throwIfAborted();
          models = [];
        }
      }
      imageAttached = shouldAttachImage(settings.model, models);
    }
    runInput = { id: runId, image: imageAttached };
    runPhase = "capturing";
    writeHotkeyProof("run-phase", { runId, phase: runPhase });
    await delay(UI_FEEDBACK_MS);
    signal.throwIfAborted();
    const { image, png } = await captureDisplay(display, signal);
    signal.throwIfAborted();
    checkDisplay(display);
    const input = settings.captureMode === "area" ? (await selectArea(image, display)).toPNG() : png;
    signal.throwIfAborted();
    checkDisplay(display);
    const captureSha256 = forced || (app.isPackaged && (process.env.CHEATYKITTY_HOTKEY_PROOF_FILE || process.env.CHEATYKITTY_EXPECTED_CAPTURE_SHA256 !== undefined))
      ? verifyCaptureProof(input, display.id, process.env) : undefined;
    runPhase = "thinking";
    writeHotkeyProof("run-phase", { runId, phase: runPhase });
    sendState({ kind: "thinking", model, ...retainedAnswer(), ...runtimeState() });
    const started = () => { requestStarted = true; };
    const answer = route ? await providers.answer(route, input, settings, signal, nativeHelperPath("vision-ocr"), started)
      : await runCodex(input, executable!, settings.timeoutSeconds, settings.model, settings.reasoningEffort, {
      signal,
      fastMode: settings.fastMode,
      onRequestStart: started,
      imageAttached,
      ocrExecutable: nativeHelperPath("vision-ocr"),
      onInvocation: (proof) => writeHotkeyProof("codex-invocation", {
        runId, captureSha256, displayId: display.id,
        attempt: proof.attempt,
        model: proof.model,
        reasoningEffort: proof.reasoningEffort,
        fastMode: proof.fastMode,
        input: proof.imageAttached ? "image+local-ocr" : "local-ocr-text-only",
        imageAttached: proof.imageAttached,
        ocrAvailable: proof.ocrAvailable,
        ocrCharacters: proof.ocrText.length,
        ocrSha256: createHash("sha256").update(proof.ocrText).digest("hex"),
        recognizedLabelCount: proof.labeledOptionLabels.length,
        recognizedLabelsSha256: createHash("sha256").update(proof.labeledOptionLabels.join("\n")).digest("hex"),
        orderedChoiceCount: proof.orderedOptionSha256s.length,
        orderedChoiceSha256s: proof.orderedOptionSha256s,
        hasImageFlag: proof.args.includes("--image")
      })
    });
    signal.throwIfAborted();
    if (!isCompleteResult(answer)) throw new Error("The model did not return a complete question and answer.");
    // The overlay only needs the checked fields, never the original CLI output.
    answer.raw = "";
    lastAnswer = commitCurrentResult(lastAnswer, answer, runId, session.current?.id ?? -1, signal.aborted);
    if (lastAnswer !== answer) throw new Error("The capture is out of date.");
    sendState({ kind: "answer", answer, model, ...runtimeState() });
    const resultDigest = boundedDigest(answer.text);
    const queryDigest = boundedDigest(answer.questionText);
    writeHotkeyProof("run-complete", { runId, outcome: "answer", label: answer.label, resultCharacters: resultDigest.characters, resultSha256: resultDigest.sha256, queryCharacters: queryDigest.characters, querySha256: queryDigest.sha256, confidence: answer.confidence });
  } catch (error) {
    const cancelled = signal.aborted;
    if (cancelled) {
      if (sameRequest(currentSettings, settings)) {
        sendState({ kind: "cancelled", requestStarted, model, ...retainedAnswer(), ...runtimeState() });
      }
    } else {
      if (!manual) session.stopAuto();
      const message = error instanceof Error ? error.message : "The request failed.";
      sendState({ kind: "error", message, model, ...retainedAnswer(), ...runtimeState() });
      const diagnostic = boundedDigest(message);
      writeHotkeyProof("run-error", { runId, phase: runPhase, errorClass: diagnosticClass(error), diagnosticCharacters: diagnostic.characters, diagnosticSha256: diagnostic.sha256 });
    }
    writeHotkeyProof("run-complete", { runId, outcome: cancelled ? "cancelled" : "error" });
  } finally {
    session.finish(run);
  }
}

function cancelQaFlow(): void {
  if (!session.current) return;
  session.cancel();
  if (selectionWindow && !selectionWindow.isDestroyed()) selectionWindow.close();
}

function shortcutAction(): void {
  writeHotkeyProof("shortcut-fired", { accelerator: registeredShortcut || currentSettings.manualShortcut, busy: !!session.current });
  if (session.current) cancelQaFlow();
  else if (currentSettings.interactionMode === "manual") startQaFlow();
}

function catalogKey(executable: Awaited<ReturnType<typeof preflightCodex>>): string {
  return JSON.stringify([executable.path, executable.identity]);
}

function fromWindow(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, window: BrowserWindow | null, file: string): boolean {
  return !!window && !window.isDestroyed() && event.sender === window.webContents
    && event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === pathToFileURL(staticPath(file)).href;
}

function registerIpc(): void {
  function settingsHandler<Args extends unknown[], T>(channel: string, handler: (signal: AbortSignal, ...args: Args) => T) {
    ipcMain.handle(channel, (event, ...args: Args) => {
      if (!fromWindow(event, settingsWindow, "settings.html") || !settingsController || quitting) {
        throw new Error("Open Settings to use this action.");
      }
      return track(Promise.resolve(handler(settingsController.signal, ...args)));
    });
  }
  settingsHandler("settings:get", () => currentSettings);
  settingsHandler("shortcut:status", () => currentSettings.interactionMode === "auto"
    ? "The manual shortcut is off in Auto mode."
    : startupShortcutError || (shortcutRegistered ? `${shortcutLabel(registeredShortcut)} is active.` : "Use Retry to register the shortcut."));
  async function mutate<T>(action: () => Promise<T>) {
    if (saving) throw new Error("Wait for the current save to finish.");
    saving = true;
    try { return await action(); }
    finally { saving = false; }
  }
  settingsHandler("providers:list", () => providers.list());
  settingsHandler("providers:models", async (signal, id: string) => {
    const models = await providers.catalog(id, signal);
    if (id === currentSettings.providerId && !session.current) {
      runInput = null;
      updateStatus();
    }
    return models;
  });
  settingsHandler("providers:test", (signal, id: string, model: string) => providers.test(id, model, signal));
  settingsHandler("providers:save", (_signal, draft: ProviderDraft) => mutate(async () => {
    const active = draft?.id === currentSettings.providerId;
    if (active) stopCapture();
    const saved = await providers.save(draft);
    if (active) {
      activeProvider = saved;
      runInput = null;
      lastAnswer = null;
      showReady();
    }
    return saved;
  }));
  settingsHandler("providers:remove", (_signal, id: string) => mutate(async () => {
    if (id === currentSettings.providerId) throw new Error("Select another model and save settings before removing this connection.");
    await providers.remove(id);
  }));
  settingsHandler("settings:save", async (_signal, settings: Settings) => {
    if (!settings || typeof settings.textOnly !== "boolean" || !["auto", "manual"].includes(settings.interactionMode)) throw new Error("Select a capture mode.");
    return mutate(() => applySettings(settings));
  });

  async function applySettings(settings: Settings): Promise<Settings> {
    if (shortcutRecordingSuspended) {
      const restored = restoreShortcutAfterRecording();
      if (currentSettings.interactionMode === "manual" && !restored.ok) throw new Error(restored.message);
    }
    if (settings.interactionMode === "auto" && settings.captureMode === "area") throw new Error("Auto capture requires Current display. Area selection needs Manual mode.");
    const validation = validateHotkey(settings.manualShortcut);
    if (!validation.ok) throw new Error(validation.message);
    const nextSettings = { ...settings, manualShortcut: validation.accelerator };
    // Do not wait for the settings file write before cancelling the old route.
    if (!sameRequest(nextSettings, currentSettings)) cancelQaFlow();
    const connection = nextSettings.providerId === "codex" ? undefined
      : (await providers.list()).find(item => item.id === nextSettings.providerId);
    if (!connection && nextSettings.providerId !== "codex") throw new Error("Select a saved connection.");
    nextSettings.model = validateModel(nextSettings.model, connection?.kind);
    const transaction = await transactShortcutRegistration(globalShortcut, {
      mode: currentSettings.interactionMode,
      accelerator: registeredShortcut || currentSettings.manualShortcut,
      registered: shortcutRegistered
    }, { mode: nextSettings.interactionMode, accelerator: nextSettings.manualShortcut }, shortcutAction, () => saveSettings(app.getPath("userData"), nextSettings));
    if (!transaction.ok) {
      if (!transaction.rollback.ok) {
        shortcutRegistered = false;
        registeredShortcut = currentSettings.manualShortcut;
        startupShortcutError = transaction.rollback.message;
        sendState({ kind: "error", shortcutError: true, message: transaction.rollback.message, model: modelLabel(), ...retainedAnswer(), ...runtimeState() });
        throw new Error(`${transaction.error instanceof Error ? transaction.error.message : String(transaction.error)} ${transaction.rollback.message}`);
      }
      throw transaction.error;
    }
    const saved: Settings = transaction.saved;
    const changed = !sameRequest(saved, currentSettings);
    shortcutRegistered = saved.interactionMode === "manual";
    registeredShortcut = shortcutRegistered ? saved.manualShortcut : "";
    currentSettings = saved;
    activeProvider = connection;
    startupShortcutError = "";
    if (changed) {
      runInput = null;
      session.stopAuto();
      cancelQaFlow();
      lastAnswer = null;
    }
    autoScheduler.setIntervalMs(saved.autoIntervalSeconds * 1000);
    applyOverlayOpacity();
    if (changed) showReady();
    else updateStatus();
    return saved;
  }
  settingsHandler("shortcut:validate", (_event, shortcut: string) => validateHotkey(shortcut));
  settingsHandler("shortcut:recording-start", () => suspendShortcutForRecording());
  settingsHandler("shortcut:recording-check", (_event, shortcut: string) => {
    let result: ReturnType<typeof validateHotkey> = { ok: false, message: "Shortcut validation failed." };
    try {
      if (!shortcutRecordingSuspended) result = { ok: false, message: "Recording session ended. Start recording again." };
      else {
        result = validateHotkey(shortcut);
        if (result.ok) {
          const available = globalShortcut.register(result.accelerator, () => undefined);
          if (available) globalShortcut.unregister(result.accelerator);
          else result = { ok: false, message: `${shortcutLabel(result.accelerator)} is already used by another app.` };
        }
      }
    } catch (error) {
      result = { ok: false, message: `Could not validate shortcut: ${error instanceof Error ? error.message : String(error)}` };
    } finally {
      const restored = restoreShortcutAfterRecording();
      if (!restored.ok) result = { ok: false, message: restored.message };
    }
    return result;
  });
  settingsHandler("shortcut:recording-stop", () => restoreShortcutAfterRecording());
  settingsHandler("shortcut:retry", () => {
    if (currentSettings.interactionMode !== "manual") return { ok: false, message: "Switch to Manual mode before registering a shortcut." };
    if (shortcutRegistered && registeredShortcut === currentSettings.manualShortcut) return { ok: true, message: `${shortcutLabel(registeredShortcut)} is already active.` };
    const staged = stageShortcutRegistration(globalShortcut, { mode: "manual", accelerator: registeredShortcut || currentSettings.manualShortcut, registered: shortcutRegistered }, { mode: "manual", accelerator: currentSettings.manualShortcut }, shortcutAction);
    staged.activate();
    shortcutRegistered = true;
    registeredShortcut = currentSettings.manualShortcut;
    startupShortcutError = "";
    updateStatus();
    return { ok: true, message: `${shortcutLabel(registeredShortcut)} is active.` };
  });
  settingsHandler("settings:preview-opacity", (_event, opacity: number) => applyOverlayOpacity(opacity));
  ipcMain.on("settings:open", (event) => {
    if (fromWindow(event, overlay, "index.html")) openSettingsWindow();
  });
  ipcMain.on("auto:active", (event, active) => {
    if (!fromWindow(event, overlay, "index.html") || currentSettings.interactionMode !== "auto") return;
    if (active === false) stopCapture();
    if (active === true && !session.autoActive && !session.current && !settingsWindow && canCapture() && overlay) {
      session.startAuto(screen.getDisplayMatching(overlay.getBounds()));
      showReady();
    }
  });
  ipcMain.on("settings:close", (event) => { if (fromWindow(event, settingsWindow, "settings.html")) settingsWindow?.close(); });
  ipcMain.on("app:quit", (event) => { if (fromWindow(event, overlay, "index.html")) app.quit(); });
  settingsHandler("codex:choose", async () => {
    const result = await dialog.showOpenDialog(settingsWindow ?? overlay!, { title: "Choose local Codex executable", properties: ["openFile"] });
    return result.canceled ? null : result.filePaths[0];
  });
  settingsHandler("codex:inspect", (signal, customPath: string) => inspectCodex(customPath, signal));
  settingsHandler("codex:models", async (signal, customPath: string) => {
    const executable = await preflightCodex(customPath, undefined, undefined, undefined, signal);
    const models = await listCodexModels(executable, signal);
    signal.throwIfAborted();
    catalogs.set(catalogKey(executable), models);
    return models;
  });
  settingsHandler("codex:test", async (signal, customPath: string, model: Settings["model"], reasoningEffort: Settings["reasoningEffort"], fastMode: boolean) => {
    const diagnostic = await inspectCodex(customPath, signal);
    signal.throwIfAborted();
    if (diagnostic.status !== "ready") return {
      connectionStatus: diagnostic.status === "wrong-binary" ? "wrong-binary" : "error",
      modelStatus: "Not tested",
      message: diagnostic.message
    };
    return testCodex(diagnostic.resolvedPath, model, reasoningEffort, fastMode === true, signal);
  });
  ipcMain.on("codex:cancel", (event) => { if (fromWindow(event, overlay, "index.html")) stopCapture(); });
  ipcMain.on("overlay:hit-regions", (event, regions: unknown) => {
    if (fromWindow(event, overlay, "index.html")) acceptHitRegions(regions);
  });
  ipcMain.on("overlay:clear-hit-regions", (event) => {
    if (!fromWindow(event, overlay, "index.html")) return;
    resetPointerRegions();
    if (session.autoActive || session.current) stopCapture();
  });
  ipcMain.handle("overlay:content-height", (event, requestedHeight: number) => {
    if (!overlay || !fromWindow(event, overlay, "index.html") || !Number.isFinite(requestedHeight)) return;
    const workArea = screen.getDisplayMatching(overlay.getBounds()).workArea;
    const height = Math.max(240, Math.min(Math.ceil(requestedHeight), workArea.height - 20));
    const bounds = overlay.getBounds();
    const y = Math.max(workArea.y + 10, Math.min(bounds.y, workArea.y + workArea.height - height - 10));
    overlay.setBounds({ x: bounds.x, y, width: bounds.width, height }, false);
  });
}

app.whenReady().then(async () => {
  if (process.platform === "darwin") app.dock?.hide();
  Menu.setApplicationMenu(null);
  const userData = app.getPath("userData");
  // Compatibility-only former product directory; it is read once and never deleted.
  const legacyUserData = path.join(app.getPath("appData"), "PeekaTest");
  const loaded = await loadSettingsWithFallback(userData, legacyUserData);
  currentSettings = loaded.settings;
  providers = new ProviderService(new ProviderStore(userData, safeStorage));
  if (currentSettings.providerId !== "codex") {
    activeProvider = (await providers.list().catch(() => [])).find(item => item.id === currentSettings.providerId);
  }
  if (loaded.migrated) await saveSettings(userData, currentSettings).catch(() => undefined);
  const validation = validateHotkey(currentSettings.manualShortcut);
  if (!validation.ok) currentSettings.manualShortcut = "CommandOrControl+Shift+Space";
  else currentSettings.manualShortcut = validation.accelerator;
  registerIpc();
  overlay = createOverlay();
  pointerPollTimer = setInterval(pollPointerRegion, 40);
  pointerPollTimer.unref();
  if (!passiveLaunch && (currentSettings.providerId === "codex" || activeProvider) && currentSettings.interactionMode === "manual") {
    shortcutRegistered = globalShortcut.register(currentSettings.manualShortcut, shortcutAction);
    if (shortcutRegistered) registeredShortcut = currentSettings.manualShortcut;
    else if (currentSettings.manualShortcut !== DEFAULT_SETTINGS.manualShortcut && globalShortcut.register(DEFAULT_SETTINGS.manualShortcut, shortcutAction)) {
      shortcutRegistered = true;
      registeredShortcut = DEFAULT_SETTINGS.manualShortcut;
      startupShortcutError = `Saved shortcut ${shortcutLabel(currentSettings.manualShortcut)} is unavailable. Fallback ${shortcutLabel(registeredShortcut)} is active; open Settings to Retry or save another shortcut.`;
    } else startupShortcutError = `Could not register ${shortcutLabel(currentSettings.manualShortcut)}. Open Settings to Retry or choose another shortcut.`;
  }
  writeHotkeyProof("startup-registration", { configured: currentSettings.manualShortcut, registered: registeredShortcut, active: shortcutRegistered, error: startupShortcutError });
  if (app.isPackaged && process.env.CHEATYKITTY_HOTKEY_PROOF_TRIGGER === "1" && shortcutRegistered) {
    setTimeout(() => shortcutAction(), 800).unref();
  }
  autoScheduler.setIntervalMs(currentSettings.autoIntervalSeconds * 1000);
  powerMonitor.on("lock-screen", stopCapture);
  powerMonitor.on("suspend", stopCapture);
  screen.on("display-removed", (_event, display) => {
    if (session.displayId === display.id) stopCapture();
  });
  screen.on("display-metrics-changed", (_event, display, metrics) => {
    if (session.displayId === display.id && metrics.some((key) => key !== "workArea")) stopCapture();
  });
});

app.on("before-quit", (event) => {
  if (quitting && !pending.size) return;
  quitting = true;
  session.stopAuto();
  cancelQaFlow();
  settingsController?.abort();
  if (pending.size) {
    event.preventDefault();
    void Promise.allSettled([...pending]).then(() => app.quit());
  }
});

app.on("will-quit", () => {
  if (pointerPollTimer) clearInterval(pointerPollTimer);
  pointerPollTimer = null;
  resetPointerRegions();
  globalShortcut.unregisterAll();
});

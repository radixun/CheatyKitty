import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { OverlayState, Settings } from "../src/types";
import type { RunCodexOptions } from "../src/codex";

const require = createRequire(import.meta.url);

// Load the actual main process with test doubles for native services and the CLI.
// No Electron instance, global shortcut, account or display is used.
test("main controls the complete capture cycle", async (t) => {
  const profile = await mkdtemp(path.join(tmpdir(), "cheatykitty-flow-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ model: "model-a" }));
  const events: OverlayState[] = [];
  const windows: Window[] = [];
  const captures: string[] = [];
  const calls: RunCodexOptions[] = [];
  const crops: unknown[] = [];
  const inputs: string[] = [];
  let cursor = 1;
  let shortcutAvailable = false;
  let hotkey: () => void = () => assert.fail("Missing registration");
  let tick: (() => void) | null = null;
  let onQuit = 0;
  let preflight = async () => ({ path: "/fixture" });
  const result = () => ({ questionText: "Question?", label: "B", text: "Blue", raw: "private input", confidence: .9 });
  let solve = async () => result();

  const state = () => events.at(-1)!;
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 500; i++) {
      if (condition()) return;
      await wait(10);
    }
    assert.fail("Timed out in state " + state()?.kind);
  };
  class Window extends EventEmitter {
    destroyed = false;
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: "" }, setWindowOpenHandler() {}, isCrashed: () => false,
      send: (channel: string, value: OverlayState) => { if (channel === "overlay:state") events.push(value); }
    });
    constructor() { super(); windows.push(this); }
    async loadFile(file: string) {
      this.webContents.mainFrame.url = pathToFileURL(file).href;
      setImmediate(() => this.emit("ready-to-show"));
    }
    get event() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
    getBounds() { return { x: 0, y: 0, width: 640, height: 320 }; }
    setVisibleOnAllWorkspaces() {} setContentProtection() {} setAlwaysOnTop() {}
    showInactive() {} show() {} setOpacity() {} focus() {} setIgnoreMouseEvents() {}
    isDestroyed() { return this.destroyed; }
    isVisible() { return !this.destroyed; }
    close() { this.destroyed = true; this.emit("closed"); }
  }

  const handlers = new Map<string, (...args: any[]) => any>();
  const ipc = Object.assign(new EventEmitter(), {
    handle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name)
  });
  const display = (id: number) => {
    const bounds = { x: 1400 * (id - 1), y: 0, width: 1400, height: 900 };
    return { id, bounds, workArea: bounds, scaleFactor: 2, rotation: 0 };
  };
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => display(1), getDisplayMatching: () => display(1),
    getAllDisplays: () => [display(1), display(2)], getCursorScreenPoint: () => ({ id: cursor }),
    getDisplayNearestPoint: (point: { id: number }) => display(point.id)
  });
  const powerMonitor = new EventEmitter();
  const app = Object.assign(new EventEmitter(), {
    whenReady: async () => {}, getPath: () => profile, quit: () => { onQuit++; }
  });
  function inject(module: string, exports: object) {
    const id = require.resolve(module);
    const previous = require.cache[id];
    require.cache[id] = { exports, loaded: true } as NodeModule;
    t.after(() => { if (previous) require.cache[id] = previous; else delete require.cache[id]; });
  }
  inject("electron", {
    app, screen, powerMonitor, Menu: { setApplicationMenu() {} }, BrowserWindow: Window, ipcMain: ipc,
    globalShortcut: { register: (_key: string, action: () => void) => {
      if (shortcutAvailable) hotkey = action;
      return shortcutAvailable;
    }, unregister() {}, unregisterAll() {} },
    nativeImage: { createFromBuffer: () => ({
      isEmpty: () => false, getSize: () => ({ width: 2800, height: 1800 }),
      crop: (bounds: unknown) => { crops.push(bounds); return { toPNG: () => Buffer.from("crop") }; }
    }) }
  });
  const { AutoCaptureScheduler } = require("../src/auto-scheduler");
  inject("../src/auto-scheduler", {
    AutoCaptureScheduler: class extends AutoCaptureScheduler {
      constructor(_: unknown, delay: number, run: () => void) {
        super({ setInterval: (f: () => void) => { tick = f; return 1; }, clearInterval: () => { tick = null; } }, delay, run);
      }
    }
  });
  inject("../src/capture-process", {
    runCaptureHelper: async (_file: string, args: string[]) => { captures.push(args[0]); return Buffer.from("fixture"); }
  });
  inject("../src/codex", {
    ...require("../src/codex"), preflightCodex: () => preflight(),
    runCodex: async (...args: any[]) => { calls.push(args[5]); inputs.push(args[0].toString()); return solve(); }
  });
  inject("../src/model-catalog", {
    ...require("../src/model-catalog"),
    listCodexModels: async () => [{ model: "model-b", inputModalities: ["text"] }]
  });
  require("../src/main");
  t.after(() => { app.emit("will-quit"); });
  await until(() => events.length > 0);
  const overlay = windows[0];
  const open = () => ipc.emit("settings:open", overlay.event);
  const invoke = (name: string, ...args: unknown[]) => handlers.get(name)!(windows.at(-1)!.event, ...args);
  const close = () => ipc.emit("settings:close", windows.at(-1)!.event);
  const save = async (patch: Partial<Settings>) => invoke("settings:save", { ...await invoke("settings:get"), ...patch });
  const auto = (active: boolean) => ipc.emit("auto:active", overlay.event, active);
  const fire = () => { assert.ok(tick); tick(); };

  await t.test("only Settings can change settings and retry restores the displayed status", async () => {
    assert.equal(state().kind, "error");
    open();
    assert.throws(() => handlers.get("settings:save")!(overlay.event, {}), /Open Settings/);
    const otherFrame = { ...windows.at(-1)!.event, senderFrame: { url: "about:blank" } };
    assert.throws(() => handlers.get("settings:get")!(otherFrame), /Open Settings/);
    assert.match(await invoke("shortcut:status"), /Could not register/);
    shortcutAvailable = true;
    assert.equal((await invoke("shortcut:retry")).ok, true);
    close();
    assert.equal(state().kind, "ready");
  });
  await t.test("manual capture uses the original display and discards late answers after a model change", async () => {
    let finish!: () => void;
    solve = () => new Promise(resolve => { finish = () => resolve(result()); });
    hotkey();
    cursor = 2;
    await until(() => !!finish);
    assert.deepEqual(captures, ["1"]);
    assert.equal(calls[0].imageAttached, true);
    open();
    await save({ model: "model-b" });
    assert.equal(calls[0].signal?.aborted, true);
    close();
    finish();
    await wait(10);
    assert.equal(state().kind, "ready");
    assert.match(state().model, /model-b/);
    assert.ok(!events.some(event => event.kind === "answer"));
  });
  await t.test("model restrictions and a user ban each prevent image input", async () => {
    solve = async () => result();
    hotkey();
    await until(() => state().kind === "answer");
    assert.equal(calls.at(-1)?.imageAttached, false);
    assert.equal(captures.at(-1), "2");
    const previous = state();
    assert.ok(previous.kind === "answer" && previous.answer.raw === "");
    open();
    await save({ model: "model-a", textOnly: true });
    close();
    hotkey();
    await until(() => state().kind === "answer");
    assert.equal(calls.at(-1)?.imageAttached, false);
  });
  await t.test("a second shortcut cancels before capture", async () => {
    const count = captures.length;
    hotkey();
    hotkey();
    await until(() => state().kind === "cancelled");
    assert.equal(captures.length, count);
  });
  await t.test("area selection sends just the scaled crop and rejects invalid rectangles and Escape", async () => {
    open();
    await save({ captureMode: "area" });
    close();
    const previous = calls.length;
    const rect = { x: 25, y: 30, width: 200, height: 120 };
    hotkey();
    await until(() => handlers.has("selection:complete"));
    handlers.get("selection:complete")!(overlay.event, rect);
    assert.ok(handlers.has("selection:complete"));
    invoke("selection:complete", rect);
    await until(() => state().kind === "answer");
    assert.deepEqual(crops, [{ x: 50, y: 60, width: 400, height: 240 }]);
    assert.equal(inputs.at(-1), "crop");
    for (const action of ["selection:cancel", "selection:complete"]) {
      hotkey();
      await until(() => handlers.has(action));
      invoke(action, { ...rect, x: -1 });
      await until(() => state().kind === "cancelled");
      assert.ok(!handlers.has("selection:complete") && !handlers.has("selection:cancel"));
    }
    assert.equal(calls.length, previous + 1);
    open();
    await save({ captureMode: "display" });
    close();
  });
  await t.test("a Settings renderer failure restores the suspended shortcut", async () => {
    open();
    assert.equal((await invoke("shortcut:recording-start")).ok, true);
    windows.at(-1)!.webContents.emit("render-process-gone");
    assert.ok(windows.at(-1)!.destroyed);
    open();
    assert.match(await invoke("shortcut:status"), /is active/);
    close();
  });
  await t.test("Auto waits for its button and never resumes after an error on closing Settings", async () => {
    open();
    await save({ interactionMode: "auto" });
    close();
    assert.equal(tick, null);
    auto(true);
    preflight = async () => { throw new Error("Synthetic error"); };
    fire();
    await until(() => state().kind === "error");
    open();
    assert.equal(state().settingsOpen, true);
    close();
    assert.equal(state().autoActive, false);
    assert.equal(tick, null);
  });
  await t.test("Auto uses the panel display and stops on lock, disconnect and loss of controls", async () => {
    preflight = async () => ({ path: "/fixture" });
    auto(true);
    fire();
    assert.equal(tick, null);
    await until(() => state().kind === "answer");
    assert.equal(captures.at(-1), "1");
    assert.ok(tick);
    powerMonitor.emit("lock-screen");
    assert.equal(tick, null);
    auto(true);
    screen.emit("display-removed", {}, display(1));
    assert.equal(tick, null);
    auto(true);
    ipc.emit("overlay:clear-hit-regions", overlay.event);
    assert.equal(tick, null);
    auto(true);
    const count = captures.length;
    fire();
    auto(false);
    await until(() => state().kind === "cancelled");
    assert.equal(captures.length, count);
    assert.equal(tick, null);
  });
  await t.test("only Settings can edit connections and a provider change stops Auto", async () => {
    const draft = { name: "Local", kind: "openai", baseUrl: "http://127.0.0.1:8000/v1", auth: "none", images: "text" };
    auto(true);
    open();
    for (const name of ["list", "save", "test", "models", "remove"]) {
      assert.throws(() => handlers.get("providers:" + name)!(overlay.event, draft), /Open Settings/);
    }
    const before = await invoke("settings:get");
    const direct = await invoke("providers:save", draft);
    assert.deepEqual(await invoke("providers:list"), [direct]);
    assert.equal(direct.apiKey, undefined);
    await assert.rejects(save({ providerId: direct.id, model: "bad id" }), /valid model ID/);
    await save({ providerId: direct.id, model: "sample" });
    assert.equal(state().provider, "Local");
    assert.equal(state().inputMode, "OCR text");
    assert.equal(state().model, "sample");
    await assert.rejects(invoke("providers:remove", direct.id), /another model/);
    close();
    assert.equal(tick, null);
    auto(true);
    open();
    await invoke("providers:save", { ...direct, name: "Renamed" });
    close();
    assert.equal(tick, null);
    assert.equal(state().provider, "Renamed");
    open();
    await save(before);
    await invoke("providers:remove", direct.id);
    assert.deepEqual(await invoke("providers:list"), []);
    await assert.rejects(save({ providerId: direct.id }), /saved connection/);
    close();
    assert.equal(state().provider, "Codex CLI");
  });
  await t.test("closing the panel stops capture and quit waits for cleanup", async () => {
    const count = captures.length;
    let resume!: () => void;
    preflight = () => new Promise(resolve => { resume = () => resolve({ path: "/fixture" }); });
    auto(true);
    fire();
    await until(() => !!resume);
    overlay.close();
    let deferred = false;
    app.emit("before-quit", { preventDefault() { deferred = true; } });
    assert.ok(deferred);
    assert.equal(tick, null);
    assert.equal(onQuit, 1);
    resume();
    await until(() => onQuit === 2);
    assert.equal(captures.length, count);
    assert.equal(tick, null);
  });
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { Display } from "electron";
import { AutoCaptureScheduler } from "../src/auto-scheduler";
import { CaptureSession, sameDisplay, sameRequest, verifyCaptureProof } from "../src/capture-session";
import { DEFAULT_SETTINGS } from "../src/settings";
import type { Settings } from "../src/types";

const auto: Settings = { ...DEFAULT_SETTINGS, interactionMode: "auto" };

function display(id = 7): Display {
  return { id, scaleFactor: 2, rotation: 0, bounds: { x: -1440, y: 0, width: 1440, height: 900 } } as Display;
}

function fixture() {
  let now = 0;
  let next: { due: number; tick: () => void } | undefined;
  const timer = new AutoCaptureScheduler({
    setInterval(tick, ms) {
      assert.equal(next, undefined);
      next = { due: now + ms, tick };
      return next;
    },
    clearInterval(handle) {
      assert.equal(handle, next);
      next = undefined;
    }
  }, 5000, () => session.begin(auto));
  const session: CaptureSession = new CaptureSession(timer);
  function advance(ms: number) {
    now += ms;
    if (next && now >= next.due) next.tick();
  }
  return { session, timer, advance };
}

test("Manual keeps the original display and settings until the current run closes", () => {
  const { session, timer } = fixture();
  const screen = display();
  const settings = { ...DEFAULT_SETTINGS };
  assert.equal(session.begin(settings), null);
  const first = session.begin(settings, screen)!;
  settings.model = "other";
  screen.bounds.x = 0;
  assert.equal(first.settings.model, DEFAULT_SETTINGS.model);
  assert.equal(first.display.bounds.x, -1440);
  assert.equal(session.displayId, 7);
  session.cancel();
  assert.ok(first.controller.signal.aborted);
  assert.equal(session.begin(settings, display(8)), null);
  session.finish(first);
  const second = session.begin(settings, display(8))!;
  assert.ok(second.id > first.id);
  session.finish(first);
  assert.equal(session.current, second);
  assert.equal(second.controller.signal.aborted, false);
  assert.equal(session.displayId, 8);
  session.finish(second);
  assert.equal(session.displayId, undefined);
  assert.equal(timer.active, false);
});

test("Auto needs an explicit start and waits a full interval after each result", () => {
  const { session, timer, advance } = fixture();
  assert.equal(session.autoActive, false);
  assert.equal(session.begin(auto, display()), null);
  const selected = display();
  session.startAuto(selected);
  selected.bounds.x = 0;
  advance(4999);
  assert.equal(session.current, null);
  advance(1);
  const first = session.current!;
  assert.equal(first.display.id, 7);
  assert.equal(first.display.bounds.x, -1440);
  assert.equal(timer.active, false);
  assert.equal(session.begin(auto), null);
  advance(14999);
  session.finish(first);
  advance(4999);
  assert.equal(session.current, null);
  advance(1);
  const second = session.current!;
  assert.equal(second.display.id, 7);
  assert.equal(second.id, first.id + 1);
});

test("a stopped Auto session stays stopped after cleanup and a visit to Settings", () => {
  const { session, timer, advance } = fixture();
  session.startAuto(display());
  const run = session.begin(auto, display(8))!;
  assert.equal(run.display.id, 7);
  session.stopAuto();
  assert.ok(run.controller.signal.aborted);
  session.finish(run);
  session.setSettingsOpen(true);
  session.startAuto(display(8));
  assert.equal(session.begin(DEFAULT_SETTINGS, display(8)), null);
  session.setSettingsOpen(false);
  advance(30000);
  assert.equal(session.current, null);
  assert.equal(session.displayId, undefined);
  assert.equal(timer.active, false);
  assert.equal(session.autoActive, false);
  session.startAuto(display(8));
  advance(5000);
  assert.equal(session.displayId, 8);
});

for (const closeFirst of [true, false]) {
  const order = closeFirst ? "before" : "after";
  test(`Auto resumes once when Settings closes ${order} cleanup`, () => {
    const { session, timer, advance } = fixture();
    session.startAuto(display());
    const run = session.begin(auto)!;
    session.setSettingsOpen(true);
    assert.ok(run.controller.signal.aborted);
    assert.equal(session.autoActive, false);
    timer.setIntervalMs(8000);
    if (closeFirst) session.setSettingsOpen(false);
    else session.finish(run);
    assert.equal(timer.active, false);
    if (closeFirst) session.finish(run);
    else session.setSettingsOpen(false);
    assert.equal(timer.active, true);
    advance(7999);
    assert.equal(session.current, null);
    advance(1);
    assert.equal(session.displayId, 7);
    assert.equal(session.current!.controller.signal.aborted, false);
  });
}

test("request changes exclude display preferences and include the input and model", () => {
  const changes: Partial<Settings>[] = [
    { interactionMode: "auto" }, { captureMode: "area" }, { codexPath: "/synthetic/codex" },
    { model: "custom" }, { reasoningEffort: "high" }, { fastMode: true }, { textOnly: true }
  ];
  for (const change of changes) {
    assert.equal(sameRequest(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, ...change }), false, Object.keys(change)[0]);
  }
  assert.equal(sameRequest(DEFAULT_SETTINGS, {
    ...DEFAULT_SETTINGS, resultLayout: "answer-only", overlayOpacity: 0.6, manualShortcut: "Command+F12", autoIntervalSeconds: 11
  }), true);
});

test("capture requires the same display, position, dimensions, scale and rotation", () => {
  const selected = display();
  assert.ok(sameDisplay(selected, display()));
  for (const change of [{ id: 8 }, { rotation: 90 }, { scaleFactor: 1 }]) {
    assert.equal(sameDisplay(selected, { ...selected, ...change }), false);
  }
  for (const key of ["x", "y", "width", "height"] as const) {
    const current = display();
    current.bounds[key] += 1;
    assert.equal(sameDisplay(selected, current), false, key);
  }
});

test("capture proof checks the selected display and every byte before a test request", () => {
  const png = Buffer.from([0, 1, 200, 255]);
  const digest = createHash("sha256").update(png).digest("hex");
  const env = {
    CHEATYKITTY_REQUIRE_CAPTURE_PROOF: "1",
    CHEATYKITTY_EXPECTED_DISPLAY_ID: "7",
    CHEATYKITTY_EXPECTED_CAPTURE_SHA256: digest
  };
  assert.equal(verifyCaptureProof(png, 7, env), digest);
  assert.throws(() => verifyCaptureProof(png, 8, env), /No image was sent/);
  assert.throws(() => verifyCaptureProof(Buffer.from([0, 1, 200, 254]), 7, env), /No image was sent/);
  assert.throws(() => verifyCaptureProof(png, 7, { CHEATYKITTY_REQUIRE_CAPTURE_PROOF: "1" }), /No image was sent/);
  assert.throws(() => verifyCaptureProof(png, 7, { CHEATYKITTY_EXPECTED_CAPTURE_SHA256: digest }), /No image was sent/);
});

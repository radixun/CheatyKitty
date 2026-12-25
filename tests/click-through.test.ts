import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { hitTestPointerRegion, PointerRegionTracker, shouldIgnoreMainMouseEvents, type HitRegions } from "../src/click-through";

test("the overlay accepts mouse input in interactive regions only", () => {
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: "none" }), true);
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: "drag" }), false);
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: "settings" }), false);
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: "quit" }), false);
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: "auto" }), false);
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: "scroll" }), false);
});

test("Auto and scroll regions accept input only while present and inside their bounds", () => {
  const base: HitRegions = {
    drag: { x: 10, y: 0, width: 92, height: 46 },
    settings: { x: 550, y: 1, width: 44, height: 44 },
    quit: { x: 595, y: 1, width: 44, height: 44 }
  };
  const auto = { x: 440, y: 6, width: 100, height: 34 };
  const scroll = { x: 1, y: 46, width: 638, height: 234 };
  const both = { ...base, auto, scroll };
  assert.equal(hitTestPointerRegion(both, { x: 440, y: 6 }), "auto");
  assert.equal(hitTestPointerRegion(both, { x: 539, y: 39 }), "auto");
  assert.equal(hitTestPointerRegion(both, { x: 540, y: 6 }), "none");
  assert.equal(hitTestPointerRegion(both, { x: 1, y: 46 }), "scroll");
  assert.equal(hitTestPointerRegion(both, { x: 638, y: 279 }), "scroll");
  assert.equal(hitTestPointerRegion(both, { x: 200, y: 280 }), "none");
  assert.equal(hitTestPointerRegion(both, { x: 558, y: 20 }), "settings");
  assert.equal(hitTestPointerRegion(both, { x: 620, y: 20 }), "quit");

  const tracker = new PointerRegionTracker();
  const autoPoint = { x: 490, y: 20 };
  const resultPoint = { x: 240, y: 140 };
  assert.deepEqual(tracker.update(both, autoPoint), { changed: true, region: "auto" });
  assert.deepEqual(tracker.update({ ...base, scroll }, autoPoint), { changed: true, region: "none" });
  assert.deepEqual(tracker.update({ ...base, scroll }, resultPoint), { changed: true, region: "scroll" });
  assert.deepEqual(tracker.update({ ...base, auto }, resultPoint), { changed: true, region: "none" });
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: tracker.current }), true);
});

test("main-process hit testing reaches none -> drag and fails safe back to none", () => {
  const regions: HitRegions = {
    drag: { x: 10, y: 0, width: 92, height: 46 },
    settings: { x: 550, y: 1, width: 44, height: 44 },
    quit: { x: 595, y: 1, width: 44, height: 44 }
  };
  const tracker = new PointerRegionTracker();
  assert.deepEqual(tracker.update(regions, { x: 300, y: 100 }), { changed: false, region: "none" });
  assert.deepEqual(tracker.update(regions, { x: 30, y: 20 }), { changed: true, region: "drag" });
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: tracker.current }), false);
  assert.deepEqual(tracker.update(regions, { x: 300, y: 100 }), { changed: true, region: "none" });
  assert.equal(shouldIgnoreMainMouseEvents({ pointerRegion: tracker.current }), true);
  assert.deepEqual(tracker.update(null, { x: 30, y: 20 }), { changed: false, region: "none" });
});

test("drag activation is driven by main-process cursor polling, not drag-region pointer events", async () => {
  const [main, renderer] = await Promise.all([readFile("src/main.ts", "utf8"), readFile("src/renderer/renderer.js", "utf8")]);
  assert.match(main, /screen\.getCursorScreenPoint\(\)/);
  assert.match(main, /setInterval\(pollPointerRegion, 40\)/);
  assert.match(renderer, /setHitRegions/);
  assert.doesNotMatch(renderer, /mouseenter|mouseleave|setPointerRegion/);
});

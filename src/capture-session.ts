import { createHash } from "node:crypto";
import type { Settings } from "./types";
import { AutoCaptureScheduler } from "./auto-scheduler";

export type CaptureRun = {
  readonly id: number;
  readonly settings: Readonly<Settings>;
  readonly display: Electron.Display;
  readonly controller: AbortController;
};

// A timer only schedules work. A separate display selection grants permission
// for the current Auto session. An error clears that selection.
export class CaptureSession {
  private sequence = 0;
  private target: Electron.Display | null = null;
  private suspended = false;
  private run: CaptureRun | null = null;

  constructor(private readonly timer: AutoCaptureScheduler) {}

  get current() { return this.run; }
  get autoActive() { return !!this.target && !this.suspended; }
  get displayId() { return this.target?.id ?? this.run?.display.id; }

  startAuto(display: Electron.Display): void {
    if (this.run || this.suspended) return;
    this.target = { ...display, bounds: { ...display.bounds } };
    this.timer.start();
  }

  stopAuto(): void {
    this.target = null;
    this.timer.stop();
    if (this.run?.settings.interactionMode === "auto") this.cancel();
  }

  setSettingsOpen(open: boolean): void {
    this.suspended = open;
    if (open) {
      this.timer.stop();
      if (this.run?.settings.interactionMode === "auto") this.cancel();
    } else if (this.autoActive && !this.run) this.timer.start();
  }

  begin(settings: Settings, manualDisplay?: Electron.Display): CaptureRun | null {
    if (this.suspended || this.run) return null;
    const display = settings.interactionMode === "auto" ? this.target : manualDisplay;
    if (!display) return null;
    this.timer.stop();
    this.run = {
      id: ++this.sequence, settings: { ...settings },
      display: { ...display, bounds: { ...display.bounds } },
      controller: new AbortController()
    };
    return this.run;
  }

  cancel(): void {
    this.run?.controller.abort();
  }

  finish(run: CaptureRun): void {
    if (this.run !== run) return;
    this.run = null;
    if (this.autoActive) this.timer.start();
  }
}

export function sameRequest(a: Settings, b: Settings): boolean {
  return a.providerId === b.providerId && a.interactionMode === b.interactionMode && a.captureMode === b.captureMode &&
    a.codexPath === b.codexPath && a.model === b.model && a.reasoningEffort === b.reasoningEffort &&
    a.fastMode === b.fastMode && a.textOnly === b.textOnly;
}

export function sameDisplay(a: Electron.Display, b: Electron.Display): boolean {
  return a.id === b.id && a.scaleFactor === b.scaleFactor && a.rotation === b.rotation &&
    a.bounds.x === b.bounds.x && a.bounds.y === b.bounds.y &&
    a.bounds.width === b.bounds.width && a.bounds.height === b.bounds.height;
}

// Test the exact bytes that runCodex will receive. Do not retain the PNG.
export function verifyCaptureProof(png: Buffer, displayId: number, env: NodeJS.ProcessEnv): string {
  const digest = createHash("sha256").update(png).digest("hex");
  if (env.CHEATYKITTY_REQUIRE_CAPTURE_PROOF === "1" || env.CHEATYKITTY_EXPECTED_CAPTURE_SHA256 !== undefined) {
    if (String(displayId) !== env.CHEATYKITTY_EXPECTED_DISPLAY_ID ||
        digest !== env.CHEATYKITTY_EXPECTED_CAPTURE_SHA256) {
      throw new Error("The test display or capture changed. No image was sent.");
    }
  }
  return digest;
}

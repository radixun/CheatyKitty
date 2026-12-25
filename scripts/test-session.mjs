import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// An execFile error can include the image or OCR text in stdout and stderr.
export async function runCaptureTool(executable, args, options) {
  try {
    return await run(executable, args, { timeout: 20_000, killSignal: "SIGKILL", ...options });
  } catch (error) {
    throw new Error(`The capture check failed in ${path.basename(executable)} (${error.signal ?? error.code ?? "unknown error"}).`);
  }
}

export async function startChild(executable, args, env) {
  const child = spawn(executable, args, { env, stdio: "ignore" });
  await once(child, "spawn");
  return child;
}

// A settings file prevents migration from the old application directory on first launch.
export async function withTestProfile(name, action) {
  const directory = await mkdtemp(path.join(tmpdir(), `cheatykitty-${name}-`));
  try {
    const userData = path.join(directory, "user-data");
    await mkdir(userData, { mode: 0o700 });
    const settings = { interactionMode: "manual", captureMode: "display", codexPath: path.join(directory, "no-codex") };
    await writeFile(path.join(userData, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
    const env = {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: directory,
      CFFIXED_USER_HOME: directory,
      TMPDIR: directory
    };
    return await action({ directory, userData, env });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function displayIdArgument(id) {
  // ScreenCaptureKit interprets zero as the current primary display.
  if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) throw new Error("The test display ID is invalid.");
  return String(id);
}

export function captureProofEnvironment(displayId, png) {
  if (!Buffer.isBuffer(png) || !png.length) throw new Error("The test capture is empty.");
  return {
    CHEATYKITTY_REQUIRE_CAPTURE_PROOF: "1",
    CHEATYKITTY_EXPECTED_DISPLAY_ID: displayIdArgument(displayId),
    CHEATYKITTY_EXPECTED_CAPTURE_SHA256: createHash("sha256").update(png).digest("hex")
  };
}

export function verifyProofEvents(invocations, expected) {
  if (!invocations.length || invocations.some((event) =>
    event.displayId !== Number(expected.CHEATYKITTY_EXPECTED_DISPLAY_ID) ||
    event.captureSha256 !== expected.CHEATYKITTY_EXPECTED_CAPTURE_SHA256)) {
    throw new Error("The application did not confirm the expected display and capture on each attempt.");
  }
}

export async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 1500);
    child.once("exit", () => { clearTimeout(force); resolve(); });
    child.kill("SIGTERM");
  });
}

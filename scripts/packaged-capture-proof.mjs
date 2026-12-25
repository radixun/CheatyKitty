import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { displayIdArgument, runCaptureTool, startChild, stopChild, withTestProfile } from "./test-session.mjs";

const output = path.resolve("artifacts/capture-proof/comparison.json");
const appExecutable = path.resolve("release/mac-arm64/CheatyKitty.app/Contents/MacOS/CheatyKitty");
const helper = path.resolve("release/mac-arm64/CheatyKitty.app/Contents/Resources/app.asar.unpacked/dist/native/sck-capture");
const electron = (await import("electron")).default;

async function waitForFile(file, child, failureFile) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error("The capture process stopped.");
    if (failureFile && await readFile(failureFile).then(() => true, () => false)) throw new Error("The application could not capture the test display.");
    try { return await readFile(file, "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await delay(100);
  }
  throw new Error("The capture process did not become ready.");
}

await mkdir(path.dirname(output), { recursive: true });
await rm(output, { force: true });
await withTestProfile("capture-proof", async ({ directory, userData, env }) => {
  const ready = path.join(directory, "background-ready.json");
  const background = await startChild(electron, ["scripts/capture-proof-background.cjs", `--user-data-dir=${path.join(directory, "background")}`], {
    ...env, CHEATYKITTY_PROOF_BACKGROUND_READY: ready
  });
  let application;
  try {
    const { displayId } = JSON.parse(await waitForFile(ready, background));
    const display = displayIdArgument(displayId);
    async function capture(file) {
      const { stdout } = await runCaptureTool(helper, [display, "0"], { env, encoding: "buffer", maxBuffer: 200 * 1024 * 1024 });
      await writeFile(path.join(directory, file), stdout, { mode: 0o600 });
    }
    await capture("hidden-baseline.png");
    application = await startChild(appExecutable, [`--user-data-dir=${userData}`], {
      ...env, CHEATYKITTY_CAPTURE_PROOF_DIR: directory, CHEATYKITTY_EXPECTED_DISPLAY_ID: display
    });
    await waitForFile(path.join(directory, "raw-control-ready.txt"), application, path.join(directory, "packaged-filtered.error.txt"));
    const geometry = JSON.parse(await readFile(path.join(directory, "packaged-filtered.geometry.json"), "utf8"));
    if (geometry.display?.id !== displayId) throw new Error("The capture used a different display.");
    await capture("raw-visible.png");
  } finally {
    await Promise.all([stopChild(application), stopChild(background)]);
  }

  // Retain only the measurements from a successful comparison.
  const comparison = await runCaptureTool(electron, ["scripts/compare-capture-proof.cjs", directory, `--user-data-dir=${path.join(directory, "comparison")}`], { env });
  await writeFile(output, await readFile(path.join(directory, "comparison.json")), { mode: 0o600 });
  process.stdout.write(comparison.stdout);
});

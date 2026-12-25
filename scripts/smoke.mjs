import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { withTestProfile } from "./test-session.mjs";

const run = promisify(execFile);

export async function runSmoke(executable, packaged) {
  await withTestProfile("smoke", async ({ directory, userData, env }) => {
    const ready = path.join(directory, "ready");
    const args = [`--user-data-dir=${userData}`, ...(packaged ? [] : ["."])];
    try {
      await run(executable, args, {
        env: { ...env, CHEATYKITTY_SMOKE: "1", CHEATYKITTY_SMOKE_READY_FILE: ready },
        timeout: 10_000, killSignal: "SIGKILL"
      });
    } catch (error) {
      throw new Error(`The smoke test could not start or finish (${error.signal ?? error.code ?? "unknown error"}).`);
    }
    const marker = await readFile(ready, "utf8").catch(() => "");
    if (marker !== "ready") throw new Error("The overlay did not confirm that it was ready.");
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packaged = process.argv.includes("--packaged");
  const executable = packaged
    ? path.resolve("release/mac-arm64/CheatyKitty.app/Contents/MacOS/CheatyKitty")
    : (await import("electron")).default;
  await runSmoke(executable, packaged);
  console.log(`${packaged ? "Packaged" : "Source"} overlay was ready. The application closed correctly.`);
}

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pngjs from "pngjs";
import { startChild, stopChild, withTestProfile } from "./test-session.mjs";
import { negativeScenarios, verifyNegativeProbes } from "./verify-runtime-evidence-privacy.mjs";

const root = path.resolve(import.meta.dirname, "..");
const appExecutable = path.join(root, "release/mac-arm64/CheatyKitty.app/Contents/MacOS/CheatyKitty");
const appAsarPath = path.join(root, "release/mac-arm64/CheatyKitty.app/Contents/Resources/app.asar");
const image = pngjs.PNG.sync.write({ width: 1, height: 1, data: Buffer.from([35, 40, 45, 255]) });
const imageDigest = createHash("sha256").update(image).digest("hex");
const metadata = {
  "model-mismatch": "model: gpt-5.6-sol\nreasoning effort: medium",
  "missing-model-metadata": "",
  "contradictory-metadata": "model: gpt-5.6-luna\nreasoning effort: medium\nmodel: gpt-5.6-sol\nreasoning effort: high"
};

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value; } catch { /* Wait for the complete file. */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function executable(file, source) {
  await writeFile(file, `#!/bin/sh\nset -e\n${source}\n`, { mode: 0o700 });
  return file;
}

function fakeCodex(headers) {
  return `
case "$1" in
  --version) echo 'codex-cli 1.0.0'; exit 0 ;;
  login) exit 0 ;;
  app-server) exit 1 ;;
  exec) ;;
  *) exit 99 ;;
esac
output=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then shift; output="$1"; fi
  shift
done
cat >/dev/null
printf '%s\\n' '${headers}' >&2
printf '%s' '{"question_text":"Synthetic QA question","option_label":"","option_number":"","answer_text":"Synthetic answer","confidence":1}' > "$output"
touch "$HOME/exec-complete"
`;
}

// Use local fixtures even when the host has an authenticated Codex installation.
export async function prepareProbe(name, { directory, userData, env }) {
  if (!negativeScenarios.includes(name)) throw new Error("Unknown negative check.");
  const codexPath = path.join(directory, "codex");
  const proof = path.join(directory, "proof.jsonl");
  const normal = fakeCodex(metadata[name] ?? "model: gpt-5.6-luna\nreasoning effort: medium");
  let afterSpawn;
  if (name === "wrong-executable") {
    await executable(codexPath, `if [ "$1" != "--version" ] || [ "$#" -ne 1 ]; then touch "$HOME/unexpected-call"; fi
touch "$HOME/version-check"
echo 'unrelated utility 1.0'`);
  } else if (name === "executable-swap") {
    await executable(codexPath, `if [ "$1" = "--version" ]; then echo 'codex-cli 1.0.0'; exit 0; fi
if [ "$1" != "login" ]; then exit 99; fi
touch "$HOME/login-ready"
tries=0
while [ ! -f "$HOME/login-proceed" ]; do
  tries=$((tries+1))
  if [ "$tries" -gt 250 ]; then exit 99; fi
  sleep 0.02
done`);
    const replacement = await executable(path.join(directory, "replacement"), normal);
    afterSpawn = async () => {
      await waitFor(() => readFile(path.join(directory, "login-ready")), 5000, "the login check");
      await rename(replacement, codexPath);
      await writeFile(path.join(directory, "login-proceed"), "continue");
    };
  } else {
    await executable(codexPath, normal);
  }

  let capture = 'cat "$HOME/fixture.png"';
  if (name === "sck-hang") capture = "trap '' TERM\nexec /bin/sleep 30";
  if (name === "sck-stderr-flood") capture = "while :; do printf '0123456789abcdef' >&2; done";
  const sck = await executable(path.join(directory, "capture"), `touch "$HOME/capture-started"\n${capture}`);
  const ocr = await executable(path.join(directory, "ocr"), `echo '{"lines":[{"text":"Synthetic QA question","confidence":1}]}'`);
  await writeFile(path.join(directory, "fixture.png"), image, { mode: 0o600 });
  await writeFile(path.join(userData, "settings.json"), JSON.stringify({
    codexPath, timeoutSeconds: 30, captureMode: "display", model: "gpt-5.6-luna", reasoningEffort: "medium",
    interactionMode: "manual", manualShortcut: "CommandOrControl+Alt+Shift+6", resultLayout: "answer-only"
  }));
  return {
    proof, afterSpawn,
    env: {
      ...env, CODEX_PATH: codexPath, CHEATYKITTY_HOTKEY_PROOF_FILE: proof, CHEATYKITTY_HOTKEY_PROOF_TRIGGER: "1",
      CHEATYKITTY_SCK_PROOF_HELPER: sck, CHEATYKITTY_OCR_PROOF_HELPER: ocr,
      CHEATYKITTY_SCK_PROOF_TIMEOUT_MS: name === "sck-hang" ? "200" : "5000"
    }
  };
}

export async function checkRejection(name, events, directory) {
  const complete = events.filter((event) => event.event === "run-complete");
  const errors = events.filter((event) => event.event === "run-error");
  if (complete.length !== 1 || complete[0].outcome !== "error" || errors.length !== 1 || complete[0].runId !== errors[0].runId) {
    throw new Error(`${name} did not reject exactly one request.`);
  }
  const invocations = events.filter((event) => event.event === "codex-invocation");
  const phase = errors[0].phase;
  if (name === "wrong-executable" || name === "executable-swap") {
    if (phase !== "preflight" || invocations.length || events.some((event) => event.event === "run-phase")) {
      throw new Error(`${name} reached capture.`);
    }
    const files = await readdir(directory);
    if (files.includes("capture-started") || files.includes("unexpected-call") || (name === "wrong-executable" && !files.includes("version-check"))) {
      throw new Error(`${name} did not stop at executable verification.`);
    }
  } else if (Object.hasOwn(metadata, name)) {
    await readFile(path.join(directory, "exec-complete"));
    if (phase !== "thinking" || invocations.length !== 1 || invocations[0].captureSha256 !== imageDigest || invocations[0].runId !== complete[0].runId) {
      throw new Error(`${name} did not test model metadata with the synthetic image.`);
    }
  } else {
    await readFile(path.join(directory, "capture-started"));
    if (phase !== "capturing" || invocations.length) throw new Error(`${name} did not stop at capture.`);
  }
}

async function runProbe(name) {
  await withTestProfile("negative", async (profile) => {
    const setup = await prepareProbe(name, profile);
    const app = await startChild(appExecutable, [`--user-data-dir=${profile.userData}`], setup.env);
    try {
      await setup.afterSpawn?.();
      const events = await waitFor(async () => {
        const rows = (await readFile(setup.proof, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
        return rows.some((event) => event.event === "run-complete") && rows.some((event) => event.event === "run-error") ? rows : null;
      }, 15_000, `${name} completion`);
      await checkRejection(name, events, profile.directory);
    } finally {
      await stopChild(app);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = path.join(root, "artifacts/packaged-negative-probes.json");
  await mkdir(path.dirname(output), { recursive: true });
  await rm(output, { force: true });
  const appAsarSha256 = createHash("sha256").update(await readFile(appAsarPath)).digest("hex");
  const scenarios = [];
  for (const scenario of negativeScenarios) {
    await runProbe(scenario);
    scenarios.push({ scenario, outcome: "rejected", appAsarSha256 });
  }
  const report = { schemaVersion: 1, appAsarSha256, scenarios };
  verifyNegativeProbes(report, appAsarSha256);
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`Packaged negative checks passed for ${scenarios.length} scenarios. app.asar SHA-256 ${appAsarSha256}`);
}

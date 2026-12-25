import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { checkPackagedParser } from "./check-packaged-parser.mjs";
import { captureProofEnvironment, displayIdArgument, runCaptureTool, startChild, stopChild, verifyProofEvents } from "./test-session.mjs";

const run = promisify(execFile);
const model = process.argv[2] || "gpt-5.6-luna";
const requestedVariant = process.argv[3] || "letter";
const scenarios = {
  letter: { label: "B", text: "4", question: "What is 2 + 2?" },
  numeric: { label: "2", text: "7", question: "What is 3 + 4?" },
  "it-output": { label: "3", text: "It throws a TypeError because the value contains a circular reference.", question: "What does this JavaScript print" },
  "it-promises": { label: "3", text: "The resulting array preserves the iterable's input order regardless of fulfillment order.", question: "Which statement about Promise.all" },
  "it-snapshot": { label: "2", text: "Write skew between transactions that update different rows after reading the same invariant.", question: "Which anomaly can still occur under snapshot isolation" },
  "it-rust": { label: "4", text: "The guard remains live across a suspension point and may not implement Send.", question: "Why can holding std::sync::MutexGuard" },
  "it-typescript": { label: "3", text: "The compatible overload signatures; the implementation signature is not directly callable.", question: "When TypeScript checks a call to an overloaded function" },
  "it-sql": { label: "4", text: "An expression index on lower(email).", question: "A PostgreSQL query filters" },
  "it-network": { label: "1", text: "The persist timer sends window probes.", question: "A TCP receiver advertises a zero window" }
};
const variant = Object.hasOwn(scenarios, requestedVariant) ? requestedVariant : "letter";
const degradedOcr = process.argv[4] === "degraded-ocr";
const supported = new Set(["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.3-codex-spark"]);
if (!supported.has(model)) throw new Error(`Unsupported E2E model: ${model}`);
const expected = scenarios[variant];
const shortcutKey = model === "gpt-5.6-luna" ? "6" : model === "gpt-5.6-sol" ? "7" : variant === "numeric" ? "9" : "8";
const { resolveCodexPath } = await import(pathToFileURL(path.resolve("dist/codex.js")).href);
const codexExecutable = process.env.CHEATYKITTY_CODEX_E2E_PATH || await resolveCodexPath("");
const testEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("CHEATYKITTY_") && name !== "ELECTRON_RUN_AS_NODE"));
const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-packaged-runtime-"));
const ready = path.join(directory, "background-ready.json");
const proof = path.join(directory, "runtime-proof.jsonl");
const realCapture = path.join(directory, "real-screen-capture.png");
const userData = path.join(directory, "user-data");
const electron = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const appExecutable = path.resolve("release/mac-arm64/CheatyKitty.app/Contents/MacOS/CheatyKitty");
const sck = path.resolve("release/mac-arm64/CheatyKitty.app/Contents/Resources/app.asar.unpacked/dist/native/sck-capture");
const ocr = path.resolve("release/mac-arm64/CheatyKitty.app/Contents/Resources/app.asar.unpacked/dist/native/vision-ocr");
const proofOcr = path.join(directory, "degraded-ocr");
const extractedAsar = path.join(directory, "app-asar");
const appAsarPath = path.resolve("release/mac-arm64/CheatyKitty.app/Contents/Resources/app.asar");
const degradedOcrText = "Partial OCR question without usable option labels";
let background;
let application;

async function waitFor(check, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

try {
  await mkdir(userData);
  await run(path.resolve("node_modules/.bin/asar"), ["extract", appAsarPath, extractedAsar]);
  const appAsarSha256 = createHash("sha256").update(await readFile(appAsarPath)).digest("hex");
  const packagedParserPath = path.join(extractedAsar, "dist/question-options.js");
  const [packagedParserBytes, workspaceParserBytes] = await Promise.all([readFile(packagedParserPath), readFile(path.resolve("dist/question-options.js"))]);
  const packagedParserSha256 = createHash("sha256").update(packagedParserBytes).digest("hex");
  const workspaceParserSha256 = createHash("sha256").update(workspaceParserBytes).digest("hex");
  if (packagedParserSha256 !== workspaceParserSha256) throw new Error(`Packaged parser parity failed: ${packagedParserSha256} != ${workspaceParserSha256}`);
  const parser = await import(`${pathToFileURL(packagedParserPath).href}?sha=${packagedParserSha256}`);
  checkPackagedParser(parser);
  const { parseOcrPayload } = parser;
  await writeFile(path.join(userData, "settings.json"), JSON.stringify({ codexPath: "", timeoutSeconds: 180, captureMode: "display", model, reasoningEffort: "medium", autoIntervalSeconds: 5, overlayOpacity: 1, interactionMode: "manual", manualShortcut: `CommandOrControl+Alt+Shift+${shortcutKey}`, resultLayout: "answer-only" }, null, 2));
  background = await startChild(electron, ["scripts/runtime-e2e-background.cjs", variant, `--user-data-dir=${path.join(directory, "background")}`], { ...testEnv, CHEATYKITTY_RUNTIME_BACKGROUND_READY: ready });
  const fixture = await waitFor(async () => JSON.parse(await readFile(ready, "utf8")), 15_000, "the synthetic background");
  if (fixture.pid !== background.pid || fixture.variant !== variant) throw new Error("The background does not match the test.");
  const captured = await runCaptureTool(sck, [displayIdArgument(fixture.displayId), "0"], { encoding: "buffer", maxBuffer: 200 * 1024 * 1024 });
  await writeFile(realCapture, captured.stdout, { mode: 0o600 });
  const expectedCapture = captureProofEnvironment(fixture.displayId, captured.stdout);
  const captureSha256 = expectedCapture.CHEATYKITTY_EXPECTED_CAPTURE_SHA256;
  const ocrResult = await runCaptureTool(ocr, [realCapture], { encoding: "utf8", timeout: 60_000 });
  let ocrPayload;
  try { ocrPayload = JSON.parse(ocrResult.stdout); }
  catch { throw new Error("The OCR result is invalid."); }
  const extractedText = ocrPayload.lines.map((line) => line.text).join("\n");
  if (!extractedText.includes(expected.question)) {
    throw new Error(`Packaged OCR missed the expected query; capture=${captureSha256}, ocr=${createHash("sha256").update(extractedText).digest("hex")}`);
  }
  const independentlyParsedContext = parseOcrPayload(ocrResult.stdout);
  if (variant === "it-snapshot" || (variant.startsWith("it-") && model === "gpt-5.3-codex-spark")) {
    const ordered = independentlyParsedContext.orderedOptions ?? [];
    if (ordered.length !== 4 || ordered[Number(expected.label) - 1]?.text !== expected.text) throw new Error(`Packaged OCR did not preserve the expected confident four-choice order; orderedCount=${ordered.length}, capture=${captureSha256}`);
  }
  if (degradedOcr) {
    if (model === "gpt-5.3-codex-spark") throw new Error("Spark cannot use the degraded-OCR vision fallback proof");
    await writeFile(proofOcr, `#!/bin/sh\nprintf '%s' '${JSON.stringify({ lines: [{ text: degradedOcrText, confidence: 0.2 }] })}'\n`);
    await chmod(proofOcr, 0o700);
  }
  application = await startChild(appExecutable, [`--user-data-dir=${userData}`], {
    ...testEnv, ...expectedCapture, CODEX_PATH: codexExecutable, CHEATYKITTY_HOTKEY_PROOF_FILE: proof,
    CHEATYKITTY_HOTKEY_PROOF_TRIGGER: "1", ...(degradedOcr ? { CHEATYKITTY_OCR_PROOF_HELPER: proofOcr } : {})
  });
  const events = await waitFor(async () => {
    const parsed = (await readFile(proof, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
    return parsed.some((event) => event.event === "run-complete") ? parsed : null;
  }, 210_000, "the packaged production capture/Codex result");
  const invocations = events.filter((event) => event.event === "codex-invocation");
  const completion = events.find((event) => event.event === "run-complete");
  if (completion?.outcome !== "answer") throw new Error("The packaged application did not return an answer.");
  verifyProofEvents(invocations, expectedCapture);
  if (invocations.some((item) => item.runId !== completion.runId || item.model !== model || item.reasoningEffort !== "medium")) throw new Error("The run, model, or reasoning effort changed.");
  const invocation = invocations.at(-1);
  const expectedResultSha256 = createHash("sha256").update(expected.text).digest("hex");
  if (completion.label !== expected.label || completion.resultSha256 !== expectedResultSha256 || completion.resultCharacters !== expected.text.length) throw new Error("The result does not match the synthetic answer.");
  if (model === "gpt-5.3-codex-spark") {
    if (invocations.some((item) => item.imageAttached || item.hasImageFlag || item.input !== "local-ocr-text-only" || !item.ocrAvailable || item.ocrCharacters < 8)) throw new Error("Spark must use OCR text only.");
  } else {
    if (invocations.some((item) => !item.imageAttached || !item.hasImageFlag || item.input !== "image+local-ocr")) throw new Error("The vision model did not receive the image.");
    if (degradedOcr && (invocation.ocrCharacters !== degradedOcrText.length || invocation.ocrSha256 !== createHash("sha256").update(degradedOcrText).digest("hex"))) throw new Error("The vision model did not receive the degraded OCR test data.");
  }
  const evidenceDirectory = path.resolve("artifacts/runtime-e2e");
  await mkdir(evidenceDirectory, { recursive: true });
  const orderedChoiceSha256s = (independentlyParsedContext.orderedOptions ?? []).map((choice) => createHash("sha256").update(choice.text).digest("hex"));
  const ocrSha256 = createHash("sha256").update(extractedText).digest("hex");
  const safeInvocation = {
    attempt: invocation.attempt, model: invocation.model, reasoningEffort: invocation.reasoningEffort, inputMode: invocation.input,
    imageAttached: invocation.imageAttached, imageFlagPresent: invocation.hasImageFlag, ocrAvailable: invocation.ocrAvailable,
    ocrCharacters: invocation.ocrCharacters, ocrSha256: invocation.ocrSha256, recognizedLabelCount: invocation.recognizedLabelCount,
    recognizedLabelsSha256: invocation.recognizedLabelsSha256, orderedChoiceCount: invocation.orderedChoiceCount,
    orderedChoiceSha256s: invocation.orderedChoiceSha256s
  };
  const evidence = {
    schemaVersion: 2, model, variant, inputMode: safeInvocation.inputMode,
    ocrMode: degradedOcr ? "degraded" : "packaged-vision", captureSha256, captureRetained: false,
    appAsarSha256, packagedParserSha256, parserParity: true, ocrCharacters: extractedText.length, ocrLineCount: ocrPayload.lines.length, ocrSha256,
    recognizedLabelCount: independentlyParsedContext.options.length,
    recognizedLabelsSha256: createHash("sha256").update(independentlyParsedContext.options.map((choice) => choice.label).join("\n")).digest("hex"),
    orderedChoiceCount: orderedChoiceSha256s.length, orderedChoiceSha256s, expectedOrdinal: Number(expected.label) || null,
    invocationMetadata: safeInvocation, outcome: completion.outcome, selectedLabel: completion.label,
    resultCharacters: completion.resultCharacters, resultSha256: completion.resultSha256,
    queryCharacters: completion.queryCharacters, querySha256: completion.querySha256, confidence: completion.confidence
  };
  await writeFile(path.join(evidenceDirectory, `${model}-${variant}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`Packaged real-capture E2E passed: ${model} ${variant}; selected=${completion.label}; resultSha256=${completion.resultSha256}; captureSha256=${captureSha256}; packagedParserSha256=${packagedParserSha256}`);
} finally {
  await Promise.all([stopChild(application), stopChild(background)]);
  await rm(directory, { recursive: true, force: true });
}

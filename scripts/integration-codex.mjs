import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { runCaptureTool, withTestProfile } from "./test-session.mjs";

const require = createRequire(import.meta.url);
const selectedModel = process.argv[2] || "gpt-5.6-luna";
const selectedEffort = process.argv[3] || "medium";
const variant = process.argv[4] === "numeric" ? "numeric" : "letter";

const isolatedRoot = await mkdtemp(path.join(tmpdir(), "cheatykitty-e2e-"));
const codexTmp = path.join(isolatedRoot, "codex-tmp");
const pngPath = path.join(isolatedRoot, "synthetic-question.png");
await mkdir(codexTmp, { mode: 0o700 });

try {
  const electron = (await import("electron")).default;
  const renderer = path.resolve("scripts/generate-synthetic-png.cjs");
  await withTestProfile("renderer", ({ env, userData }) =>
    runCaptureTool(electron, [renderer, pngPath, variant, `--user-data-dir=${userData}`], { env }));
  const png = await readFile(pngPath);
  if (png.length < 100) throw new Error("Synthetic PNG is unexpectedly empty");

  process.env.TMPDIR = codexTmp;
  const { preflightCodex, runCodex } = require("../dist/codex.js");
  const executable = await preflightCodex("");
  console.log(`Run Codex with a ${png.length}-byte synthetic PNG.`);
  const invocations = [];
  const answer = await runCodex(png, executable, 180, selectedModel, selectedEffort, {
    ocrExecutable: process.env.CHEATYKITTY_OCR_HELPER || path.resolve("dist/native/vision-ocr"),
    onInvocation: (proof) => invocations.push(proof)
  });
  console.log("E2E checkpoint: runCodex returned; validating raw and parsed JSON");

  const raw = JSON.parse(answer.raw);
  if (!raw || typeof raw !== "object") throw new Error("Codex raw output is not a JSON object");
  if (!answer.questionText || !answer.label || !answer.text || answer.confidence === null) {
    throw new Error("The parsed answer is incomplete.");
  }
  const expected = variant === "numeric" ? { label: "2", text: "7" } : { label: "B", text: "4" };
  if (answer.label.toUpperCase() !== expected.label || answer.text.trim() !== expected.text) {
    throw new Error("The answer does not match the synthetic question.");
  }
  const includesOcr = (proof) => proof.prompt.includes(JSON.stringify(proof.ocrText.slice(0, 12000)));
  if (!invocations.length || invocations.some((proof) => proof.model !== selectedModel || proof.reasoningEffort !== selectedEffort || !includesOcr(proof))) throw new Error("The request does not match the model, reasoning effort, or OCR text.");
  const spark = selectedModel === "gpt-5.3-codex-spark";
  if (invocations.some((proof) => proof.imageAttached === spark || proof.args.includes("--image") === spark || (spark && proof.args.includes(pngPath)))) throw new Error(`Input mode mismatch for ${selectedModel}`);
  console.log(`E2E invocation proof: ${JSON.stringify(invocations.map((proof) => ({ attempt: proof.attempt, imageAttached: proof.imageAttached, hasOcrText: includesOcr(proof), hasImageFlag: proof.args.includes("--image") })))}`);

  const leftovers = await readdir(codexTmp);
  if (leftovers.length !== 0) throw new Error(`Temporary artifacts remain after success: ${leftovers.join(", ")}`);
  console.log(`Codex E2E passed (${variant}): ${answer.label} — ${answer.text}; confidence=${answer.confidence}`);
  console.log("Codex raw output is valid JSON; isolated Codex temp directory is empty after success.");
} finally {
  await rm(isolatedRoot, { recursive: true, force: true });
}

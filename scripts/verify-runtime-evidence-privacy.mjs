import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { assertPrivacySafeObject } from "./evidence-privacy.mjs";

const root = path.resolve(import.meta.dirname, "..");
const expectedNames = [
  "gpt-5.6-luna-letter", "gpt-5.6-sol-letter", "gpt-5.3-codex-spark-letter", "gpt-5.3-codex-spark-numeric",
  "gpt-5.6-luna-it-output", "gpt-5.6-luna-it-promises", "gpt-5.6-sol-it-snapshot", "gpt-5.6-sol-it-rust",
  "gpt-5.3-codex-spark-it-typescript", "gpt-5.3-codex-spark-it-sql", "gpt-5.3-codex-spark-it-network"
];
export const negativeScenarios = ["wrong-executable", "executable-swap", "model-mismatch", "missing-model-metadata", "contradictory-metadata", "sck-hang", "sck-stderr-flood"];
const expectedLabels = {
  letter: "B", numeric: "2", "it-output": "3", "it-promises": "3", "it-snapshot": "2",
  "it-rust": "4", "it-typescript": "3", "it-sql": "4", "it-network": "1"
};

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const exactFields = (value, fields) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
const ocrFields = ["ocrCharacters", "ocrSha256", "recognizedLabelCount", "recognizedLabelsSha256", "orderedChoiceCount", "orderedChoiceSha256s"];
const runtimeFields = [
  ...ocrFields, "schemaVersion", "model", "variant", "inputMode", "ocrMode", "captureSha256", "captureRetained", "appAsarSha256",
  "packagedParserSha256", "parserParity", "ocrLineCount", "expectedOrdinal", "invocationMetadata", "outcome", "selectedLabel",
  "resultCharacters", "resultSha256", "queryCharacters", "querySha256", "confidence"
];
const invocationFields = [...ocrFields, "attempt", "model", "reasoningEffort", "inputMode", "imageAttached", "imageFlagPresent", "ocrAvailable"];

function validOcr(value) {
  return count(value.ocrCharacters) && hash(value.ocrSha256) && count(value.recognizedLabelCount) && hash(value.recognizedLabelsSha256) &&
    count(value.orderedChoiceCount) && Array.isArray(value.orderedChoiceSha256s) &&
    value.orderedChoiceSha256s.length === value.orderedChoiceCount && value.orderedChoiceSha256s.every(hash);
}

export function verifyRuntimeRecord(value, name, appAsarSha256) {
  if (!expectedNames.includes(name) || !exactFields(value, runtimeFields) || !exactFields(value.invocationMetadata, invocationFields)) {
    throw new Error("The runtime record contains missing or unknown fields.");
  }
  const { model, variant, invocationMetadata: request } = value;
  const image = model !== "gpt-5.3-codex-spark";
  const input = image ? "image+local-ocr" : "local-ocr-text-only";
  if (!hash(appAsarSha256) || value.schemaVersion !== 2 || value.appAsarSha256 !== appAsarSha256 ||
      typeof model !== "string" || typeof variant !== "string" || !Object.hasOwn(expectedLabels, variant) ||
      `${model}-${variant}` !== name || value.selectedLabel !== expectedLabels[variant] ||
      value.expectedOrdinal !== (Number(value.selectedLabel) || null) || value.inputMode !== input ||
      value.ocrMode !== (image && variant === "letter" ? "degraded" : "packaged-vision") ||
      value.captureRetained !== false || value.parserParity !== true || value.outcome !== "answer" ||
      ![value.captureSha256, value.packagedParserSha256, value.resultSha256, value.querySha256].every(hash) ||
      ![value.ocrLineCount, value.resultCharacters, value.queryCharacters].every((n) => count(n) && n > 0) ||
      !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1 || !validOcr(value) ||
      ![1, 2].includes(request.attempt) || request.model !== model || request.reasoningEffort !== "medium" ||
      request.inputMode !== input || request.imageAttached !== image || request.imageFlagPresent !== image ||
      typeof request.ocrAvailable !== "boolean" || (!image && !request.ocrAvailable) || !validOcr(request)) {
    throw new Error("The runtime record does not match the test or the application.");
  }
  assertPrivacySafeObject(value);
}

export function verifyNegativeProbes(value, appAsarSha256) {
  const scenarios = negativeScenarios.map((scenario) => ({ scenario, outcome: "rejected", appAsarSha256 }));
  if (!hash(appAsarSha256) || !isDeepStrictEqual(value, { schemaVersion: 1, appAsarSha256, scenarios })) {
    throw new Error("The negative checks do not match the application or the expected results.");
  }
}

async function readRecord(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch { throw new Error("Could not read the test record."); }
}

export async function verifyEvidence(project = root) {
  const evidenceDirectory = path.join(project, "artifacts/runtime-e2e");
  const files = await readdir(evidenceDirectory, { withFileTypes: true });
  const expectedFiles = expectedNames.map((name) => `${name}.json`).sort();
  if (files.some((file) => !file.isFile()) || !isDeepStrictEqual(files.map((file) => file.name).sort(), expectedFiles)) {
    throw new Error("The runtime directory must contain only the 11 test records.");
  }
  const captureFiles = await readdir(path.join(project, "artifacts/capture-proof"), { withFileTypes: true })
    .catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  if (captureFiles.some((file) => !file.isFile() || file.name !== "comparison.json")) {
    throw new Error("The capture directory must contain only the comparison record.");
  }
  const archive = path.join(project, "release/mac-arm64/CheatyKitty.app/Contents/Resources/app.asar");
  const appAsarSha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
  for (const name of expectedNames) {
    const value = await readRecord(path.join(evidenceDirectory, `${name}.json`));
    verifyRuntimeRecord(value, name, appAsarSha256);
  }
  verifyNegativeProbes(await readRecord(path.join(project, "artifacts/packaged-negative-probes.json")), appAsarSha256);
  return { status: "PASS", schemaVersion: 2, recordCount: files.length, appAsarSha256 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await verifyEvidence();
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(report));
  else console.log(`Privacy check passed for ${report.recordCount} runtime records and the negative checks.`);
}

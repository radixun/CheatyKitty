import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { withTestProfile } from "../scripts/test-session.mjs";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const appHash = digest("synthetic archive");
const fixtureHash = digest("synthetic record");
const model = "gpt-5.6-luna";
const ocr = {
  ocrCharacters: 80, ocrSha256: fixtureHash, recognizedLabelCount: 3, recognizedLabelsSha256: fixtureHash,
  orderedChoiceCount: 0, orderedChoiceSha256s: []
};

function record(model: string, variant: string, label: string) {
  const image = model !== "gpt-5.3-codex-spark";
  const inputMode = image ? "image+local-ocr" : "local-ocr-text-only";
  return {
    ...ocr, schemaVersion: 2, model, variant, inputMode, ocrMode: image && variant === "letter" ? "degraded" : "packaged-vision",
    captureSha256: fixtureHash, captureRetained: false, appAsarSha256: appHash, packagedParserSha256: fixtureHash,
    parserParity: true, ocrLineCount: 4, expectedOrdinal: Number(label) || null,
    invocationMetadata: {
      ...ocr, attempt: 1, model, reasoningEffort: "medium", inputMode, imageAttached: image, imageFlagPresent: image, ocrAvailable: true
    },
    outcome: "answer", selectedLabel: label, resultCharacters: 1, resultSha256: fixtureHash,
    queryCharacters: 14, querySha256: fixtureHash, confidence: 1
  };
}

test("runtime evidence rejects unknown fields, wrong captures and inconsistent model routes", async () => {
  const { verifyRuntimeRecord } = await import("../scripts/verify-runtime-evidence-privacy.mjs");
  const valid = record(model, "letter", "B");
  const verify = (value: object) => verifyRuntimeRecord(value, model + "-letter", appHash);
  assert.doesNotThrow(() => verify(valid));
  for (const change of [
    { captureRetained: true }, { note: "synthetic text" }, { resultSha256: "raw data" }, { recognizedLabelCount: "data" },
    { orderedChoiceCount: 1, orderedChoiceSha256s: ["raw data"] }, { outcome: "error" }, { parserParity: false },
    { appAsarSha256: fixtureHash }, { model: "gpt-5.6-sol" }, { selectedLabel: "A" },
    { invocationMetadata: { ...valid.invocationMetadata, extra: "data" } },
    { invocationMetadata: { ...valid.invocationMetadata, imageFlagPresent: false } }
  ]) assert.throws(() => verify({ ...valid, ...change }));
});

test("evidence checks reject extra images, unknown files and invalid negative results", async () => {
  const { negativeScenarios, verifyEvidence } = await import("../scripts/verify-runtime-evidence-privacy.mjs");
  await withTestProfile("records", async ({ directory }: { directory: string }) => {
    const resources = path.join(directory, "release/mac-arm64/CheatyKitty.app/Contents/Resources");
    const records = path.join(directory, "artifacts/runtime-e2e");
    const capture = path.join(directory, "artifacts/capture-proof");
    await Promise.all([resources, records, capture].map((dir) => mkdir(dir, { recursive: true })));
    await writeFile(path.join(resources, "app.asar"), "synthetic archive");
    const spark = "gpt-5.3-codex-spark", sol = "gpt-5.6-sol";
    for (const [id, variant, label] of [
      [model, "letter", "B"], [sol, "letter", "B"], [spark, "letter", "B"], [spark, "numeric", "2"],
      [model, "it-output", "3"], [model, "it-promises", "3"], [sol, "it-snapshot", "2"], [sol, "it-rust", "4"],
      [spark, "it-typescript", "3"], [spark, "it-sql", "4"], [spark, "it-network", "1"]
    ]) await writeFile(path.join(records, `${id}-${variant}.json`), JSON.stringify(record(id, variant, label)));
    const file = path.join(directory, "artifacts/packaged-negative-probes.json");
    const scenarios = negativeScenarios.map((scenario: string) => ({ scenario, outcome: "rejected", appAsarSha256: appHash }));
    const save = () => writeFile(file, JSON.stringify({ schemaVersion: 1, appAsarSha256: appHash, scenarios }));
    await save();
    assert.equal((await verifyEvidence(directory)).recordCount, 11);
    scenarios[0].outcome = "accepted";
    await save();
    await assert.rejects(verifyEvidence(directory), /negative checks/);
    await writeFile(path.join(capture, "raw.png"), "synthetic");
    await assert.rejects(verifyEvidence(directory), /capture directory/);
    await writeFile(path.join(records, "trace.txt"), "synthetic");
    await assert.rejects(verifyEvidence(directory), /runtime directory/);
  });
});

test("all packaged negative checks use local fixtures and verify the rejection phase", async () => {
  const { prepareProbe, checkRejection } = await import("../scripts/packaged-negative-probes.mjs");
  const { negativeScenarios } = await import("../scripts/verify-runtime-evidence-privacy.mjs");
  for (const scenario of negativeScenarios) {
    let directory = "";
    await withTestProfile("negative-test", async (profile: { directory: string; userData: string; env: NodeJS.ProcessEnv }) => {
      directory = profile.directory;
      const { env } = await prepareProbe(scenario, profile);
      const settings = JSON.parse(await readFile(path.join(profile.userData, "settings.json"), "utf8"));
      assert.equal(settings.codexPath, env.CODEX_PATH);
      for (const helper of [env.CODEX_PATH, env.CHEATYKITTY_SCK_PROOF_HELPER, env.CHEATYKITTY_OCR_PROOF_HELPER]) {
        assert.equal(path.dirname(helper), directory);
        await access(helper);
      }
      const preflight = ["wrong-executable", "executable-swap"].includes(scenario);
      const phase = preflight ? "preflight" : scenario.startsWith("sck-") ? "capturing" : "thinking";
      const error = { event: "run-error", runId: 1, phase };
      const complete = { event: "run-complete", runId: 1, outcome: "error" };
      const events: object[] = [error, complete];
      if (preflight) await writeFile(path.join(directory, "version-check"), "");
      else await writeFile(path.join(directory, "capture-started"), "");
      if (phase === "thinking") {
        await writeFile(path.join(directory, "exec-complete"), "");
        const captureSha256 = digest(await readFile(path.join(directory, "fixture.png")));
        events.push({ event: "codex-invocation", runId: 1, captureSha256 });
      }
      await checkRejection(scenario, events, directory);
      error.phase = "other";
      await assert.rejects(checkRejection(scenario, events, directory));
    });
    await assert.rejects(access(directory), { code: "ENOENT" });
  }
});

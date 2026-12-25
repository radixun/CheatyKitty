import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CodexInvocationProof, assertCodexExecutionMetadata, buildCodexArgs, buildCodexRequest, buildValidationArgs, codexCandidateDetails, compactProcessDiagnostic, inspectCodex, preflightCodexPath, redactSensitiveDiagnostic, resolveCodex, resolveCodexPath, runCodex, testCodex, withTempWorkspace } from "../src/codex";
import type { QuestionContext } from "../src/question-options";

function fakeCodexScript(body: string, metadata = 'echo "model: $selected_model" >&2\necho "reasoning effort: medium" >&2') {
  return `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 1.0.0"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using synthetic test fixture"; exit 0; fi
selected_model=""
previous=""
for argument in "$@"; do
  if [ "$previous" = "--model" ]; then selected_model="$argument"; fi
  previous="$argument"
done
${metadata}
${body}`;
}

test("resolves an executable from CODEX_PATH before PATH", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "cheatykitty-resolve-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = path.join(dir, "custom-codex");
  await writeFile(executable, "#!/bin/sh\nexit 0\n");
  await chmod(executable, 0o700);
  assert.equal(await resolveCodexPath("", { CODEX_PATH: executable, PATH: "" }, dir), executable);
});

test("builds safe one-shot read-only arguments without a shell", () => {
  const args = buildCodexArgs({ imagePath: "/tmp/a.png", schemaPath: "/tmp/s.json", outputPath: "/tmp/o.json", workDir: "/tmp/work" });
  assert.deepEqual(args.slice(0, 8), ["exec", "--ephemeral", "--ignore-user-config", "--sandbox", "read-only", "--skip-git-repo-check", "--color", "never"]);
  assert.equal(args[args.indexOf("--image") + 1], "/tmp/a.png");
  assert.ok(!args.includes("danger-full-access"));
  assert.equal(args[args.indexOf("--model") + 1], "gpt-5.6-luna");
  assert.equal(args[args.indexOf("--config") + 1], 'model_reasoning_effort="medium"');
});

test("preserves exact model and effort for the original model profiles", () => {
  for (const model of ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.3-codex-spark"] as const) {
    const args = buildCodexArgs({ imagePath: "/tmp/a.png", schemaPath: "/tmp/s.json", outputPath: "/tmp/o.json", workDir: "/tmp/work" }, model, "medium");
    assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 4), ["--model", model, "--config", 'model_reasoning_effort="medium"']);
  }
});

test("Spark uses exact selected model with OCR text and no image attachment", () => {
  const paths = { imagePath: "/tmp/private-capture.png", schemaPath: "/tmp/s.json", outputPath: "/tmp/o.json", workDir: "/tmp/work" };
  const context: QuestionContext = { lines: [{ text: "What is 2 + 2?", confidence: 1 }, { text: "B. 4", confidence: 1 }], questionText: "What is 2 + 2?", options: [{ label: "B", text: "4" }], ocrText: "What is 2 + 2?\nB. 4" };
  const request = buildCodexRequest(paths, context, "gpt-5.3-codex-spark", "medium");
  assert.equal(request.model, "gpt-5.3-codex-spark");
  assert.equal(request.reasoningEffort, "medium");
  assert.equal(request.imageAttached, false);
  assert.equal(request.args.includes("--image"), false);
  assert.equal(request.args.includes(paths.imagePath), false);
  assert.deepEqual(request.args.slice(request.args.indexOf("--model"), request.args.indexOf("--model") + 4), ["--model", "gpt-5.3-codex-spark", "--config", 'model_reasoning_effort="medium"']);
  assert.match(request.prompt, /Local macOS Vision OCR/);
  assert.match(request.prompt, /What is 2 \+ 2\?/);
  assert.match(request.prompt, /B\. 4/);
  assert.doesNotMatch(request.prompt, /private-capture\.png/);
  assert.match(request.prompt, /count them from top to bottom starting at 1/);
  assert.match(request.prompt, /option_label "" and option_number "3"/);
  assert.deepEqual(request.labeledOptionLabels, ["B"]);
  assert.equal(request.orderedOptionSha256s.length, 0);
});

test("Luna and Sol keep image input while receiving OCR context", () => {
  const paths = { imagePath: "/tmp/a.png", schemaPath: "/tmp/s.json", outputPath: "/tmp/o.json", workDir: "/tmp/work" };
  const context: QuestionContext = { lines: [{ text: "1. One", confidence: 1 }], questionText: "Q", options: [{ label: "1", text: "One" }], ocrText: "Q\n1. One" };
  for (const model of ["gpt-5.6-luna", "gpt-5.6-sol"] as const) {
    const request = buildCodexRequest(paths, context, model, "medium");
    assert.equal(request.imageAttached, true);
    assert.equal(request.args[request.args.indexOf("--image") + 1], paths.imagePath);
    assert.equal(JSON.parse(request.prompt.split("\n").at(-1)!).ocrText, context.ocrText);
  }
});

test("vision model treats inferred OCR order as supplemental while Spark receives ordered OCR", () => {
  const context: QuestionContext = { lines: [], questionText: "Q", options: [], orderedOptions: [{ label: "1", text: "Missing first choice" }, { label: "2", text: "Correct choice" }, { label: "3", text: "Last choice" }], ocrText: "partial OCR", ocrAvailable: true };
  const paths = { imagePath: "/tmp/capture.png", schemaPath: "/tmp/schema.json", outputPath: "/tmp/output.json", workDir: "/tmp" };
  const luna = buildCodexRequest(paths, context, "gpt-5.6-luna", "medium");
  const spark = buildCodexRequest(paths, context, "gpt-5.3-codex-spark", "medium");
  assert.match(luna.prompt, /image is authoritative[\s\S]*may omit or reorder choices/);
  assert.doesNotMatch(luna.prompt, /Visual order 2: Correct choice/);
  assert.match(spark.prompt, /Visual order 2: Correct choice/);
});

test("Luna and Sol continue with the image when local OCR fails", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-vision-without-ocr-"));
  const ocr = path.join(directory, "ocr");
  const codex = path.join(directory, "codex");
  try {
    await writeFile(ocr, "#!/bin/sh\necho 'no readable text' >&2\nexit 7\n");
    await writeFile(codex, fakeCodexScript(`
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then shift; out="$1"; fi
  shift
done
printf '%s' '{"question_text":"What is 2 + 2?","option_label":"B","option_number":"","answer_text":"4","confidence":1}' > "$out"
`));
    await Promise.all([chmod(ocr, 0o700), chmod(codex, 0o700)]);
    for (const model of ["gpt-5.6-luna", "gpt-5.6-sol"] as const) {
      const proofs: CodexInvocationProof[] = [];
      const verified = await preflightCodexPath(codex);
      const answer = await runCodex(Buffer.from("real screen pixels"), verified, 5, model, "medium", { ocrExecutable: ocr, onInvocation: (proof) => proofs.push(proof) });
      assert.equal(`${answer.label} — ${answer.text}`, "B — 4");
      assert.equal(proofs.length, 1);
      assert.equal(proofs[0].imageAttached, true);
      assert.equal(proofs[0].ocrAvailable, false);
      assert.match(proofs[0].prompt, /Use the attached image as the authoritative question/);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Spark fails clearly before invocation when local OCR is unavailable", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-spark-no-ocr-"));
  const ocr = path.join(directory, "ocr");
  const codex = path.join(directory, "codex");
  try {
    await writeFile(ocr, "#!/bin/sh\necho 'no readable text' >&2\nexit 7\n");
    await writeFile(codex, fakeCodexScript(`echo invoked > "${directory}/codex-was-invoked"\nexit 99`));
    await Promise.all([chmod(ocr, 0o700), chmod(codex, 0o700)]);
    const verified = await preflightCodexPath(codex);
    await assert.rejects(runCodex(Buffer.from("real screen pixels"), verified, 5, "gpt-5.3-codex-spark", "medium", { ocrExecutable: ocr }), /Spark needs readable local OCR.*no readable text/i);
    await assert.rejects(access(path.join(directory, "codex-was-invoked")));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("ambiguous first answer gets exactly one same-model text repair", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-repair-"));
  const ocr = path.join(directory, "ocr");
  const codex = path.join(directory, "codex");
  const state = path.join(directory, "state");
  try {
    await writeFile(ocr, `#!/bin/sh\nprintf '%s' '{"lines":[{"text":"Question?","confidence":1},{"text":"A. Same","confidence":1},{"text":"B. Same","confidence":1}]}'\n`);
    await writeFile(codex, fakeCodexScript(`out=''\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--output-last-message" ]; then shift; out="$1"; fi\n  shift\ndone\nif [ -f "${state}" ]; then printf '%s' '{"question_text":"Question?","option_label":"B","option_number":"","answer_text":"Same","confidence":1}' > "$out"; else touch "${state}"; printf '%s' '{"question_text":"Question?","option_label":"","option_number":"","answer_text":"Same","confidence":0.5}' > "$out"; fi\n`));
    await Promise.all([chmod(ocr, 0o700), chmod(codex, 0o700)]);
    const proofs: Array<{ attempt: number; model: string; imageAttached: boolean; prompt: string }> = [];
    const answer = await runCodex(Buffer.from("png"), await preflightCodexPath(codex), 5, "gpt-5.3-codex-spark", "medium", { ocrExecutable: ocr, onInvocation: (proof) => proofs.push(proof) });
    assert.equal(`${answer.label} — ${answer.text}`, "B — Same");
    assert.deepEqual(proofs.map(({ attempt, model, imageAttached }) => ({ attempt, model, imageAttached })), [
      { attempt: 1, model: "gpt-5.3-codex-spark", imageAttached: false },
      { attempt: 2, model: "gpt-5.3-codex-spark", imageAttached: false }
    ]);
    assert.match(proofs[1].prompt, /Repair it once/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("former 'Codex could not identify one visible answer option after one repair attempt' case returns useful unlabeled text", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-unlabeled-fallback-"));
  const ocr = path.join(directory, "ocr");
  const codex = path.join(directory, "codex");
  try {
    await writeFile(ocr, `#!/bin/sh\nprintf '%s' '{"lines":[{"text":"Question text","confidence":1},{"text":"A. One","confidence":1},{"text":"B. Two","confidence":1}]}'\n`);
    await writeFile(codex, fakeCodexScript(`
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then shift; out="$1"; fi
  shift
done
printf '%s' '{"question_text":"Question text","option_label":"","option_number":"","answer_text":"Useful paraphrased answer","confidence":0.7}' > "$out"
`));
    await Promise.all([chmod(ocr, 0o700), chmod(codex, 0o700)]);
    const attempts: number[] = [];
    const answer = await runCodex(Buffer.from("png"), await preflightCodexPath(codex), 5, "gpt-5.6-luna", "medium", { ocrExecutable: ocr, onInvocation: (proof) => attempts.push(proof.attempt) });
    assert.deepEqual(attempts, [1, 2]);
    assert.equal(answer.label, "");
    assert.equal(answer.text, "Useful paraphrased answer");
    assert.equal(answer.needsReview, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("explicit OCR conflict does not force a repair or veto a useful vision result", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-conflict-repair-"));
  const ocr = path.join(directory, "ocr");
  const codex = path.join(directory, "codex");
  const state = path.join(directory, "state");
  try {
    await writeFile(ocr, `#!/bin/sh\nprintf '%s' '{"lines":[{"text":"Question text","confidence":1},{"text":"A. One","confidence":1},{"text":"B. Two","confidence":1},{"text":"C. Three","confidence":1}]}'\n`);
    await writeFile(codex, fakeCodexScript(`
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then shift; out="$1"; fi
  shift
done
if [ -f "${state}" ]; then
  printf '%s' '{"question_text":"Question text","option_label":"B","option_number":"","answer_text":"second choice","confidence":0.9}' > "$out"
else
  touch "${state}"
  printf '%s' '{"question_text":"Question text","option_label":"B","option_number":"","answer_text":"Three","confidence":0.6}' > "$out"
fi
`));
    await Promise.all([chmod(ocr, 0o700), chmod(codex, 0o700)]);
    const attempts: number[] = [];
    const answer = await runCodex(Buffer.from("png"), await preflightCodexPath(codex), 5, "gpt-5.6-sol", "medium", { ocrExecutable: ocr, onInvocation: (proof) => attempts.push(proof.attempt) });
    assert.deepEqual(attempts, [1]);
    assert.equal(`${answer.label} — ${answer.text}`, "B — Three");
    assert.equal(answer.needsReview, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("production exec accepts exact authoritative model and reasoning metadata", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-exact-metadata-"));
  const codex = path.join(directory, "codex");
  const ocr = path.join(directory, "ocr");
  try {
    await writeFile(ocr, `#!/bin/sh\nprintf '%s' '{"lines":[{"text":"What is 2 + 2?","confidence":1},{"text":"A. 3","confidence":1},{"text":"B. 4","confidence":1}]}'\n`);
    await writeFile(codex, fakeCodexScript(`out=''\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--output-last-message" ]; then shift; out="$1"; fi; shift; done\nprintf '%s' '{"question_text":"What is 2 + 2?","option_label":"B","option_number":"","answer_text":"4","confidence":1}' > "$out"`));
    await Promise.all([chmod(codex, 0o700), chmod(ocr, 0o700)]);
    const answer = await runCodex(Buffer.from("synthetic pixels"), await preflightCodexPath(codex), 5, "gpt-5.6-luna", "medium", { ocrExecutable: ocr });
    assert.equal(`${answer.label} — ${answer.text}`, "B — 4");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("production exec rejects a successful answer when resolved model mismatches", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-mismatch-metadata-"));
  const codex = path.join(directory, "codex");
  const ocr = path.join(directory, "ocr");
  try {
    await writeFile(ocr, `#!/bin/sh\nprintf '%s' '{"lines":[{"text":"Synthetic question","confidence":1}]}'\n`);
    await writeFile(codex, fakeCodexScript(`out=''\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--output-last-message" ]; then shift; out="$1"; fi; shift; done\nprintf '%s' '{"question_text":"Synthetic question","option_label":"","option_number":"","answer_text":"Valid-looking answer","confidence":1}' > "$out"`, 'echo "model: gpt-5.6-sol" >&2\necho "reasoning effort: medium" >&2'));
    await Promise.all([chmod(codex, 0o700), chmod(ocr, 0o700)]);
    await assert.rejects(runCodex(Buffer.from("synthetic pixels"), await preflightCodexPath(codex), 5, "gpt-5.6-luna", "medium", { ocrExecutable: ocr }), /different model or reasoning effort/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("production exec rejects successful output with missing resolved metadata", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-missing-metadata-"));
  const codex = path.join(directory, "codex");
  const ocr = path.join(directory, "ocr");
  try {
    await writeFile(ocr, `#!/bin/sh\nprintf '%s' '{"lines":[{"text":"Synthetic question","confidence":1}]}'\n`);
    await writeFile(codex, fakeCodexScript(`out=''\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--output-last-message" ]; then shift; out="$1"; fi; shift; done\nprintf '%s' '{"question_text":"Synthetic question","option_label":"","option_number":"","answer_text":"Valid-looking answer","confidence":1}' > "$out"`, ":"));
    await Promise.all([chmod(codex, 0o700), chmod(ocr, 0o700)]);
    await assert.rejects(runCodex(Buffer.from("synthetic pixels"), await preflightCodexPath(codex), 5, "gpt-5.6-luna", "medium", { ocrExecutable: ocr }), /exactly one authoritative model and one reasoning metadata line/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("production exec rejects contradictory metadata after an exact pair", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-contradictory-metadata-"));
  const codex = path.join(directory, "codex");
  const ocr = path.join(directory, "ocr");
  try {
    await writeFile(ocr, `#!/bin/sh\nprintf '%s' '{"lines":[{"text":"Synthetic question","confidence":1}]}'\n`);
    const metadata = "echo 'model: gpt-5.6-luna' >&2\necho 'reasoning effort: medium' >&2\necho 'model: gpt-5.6-sol' >&2\necho 'reasoning effort: high' >&2";
    await writeFile(codex, fakeCodexScript(`out=''\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--output-last-message" ]; then shift; out="$1"; fi; shift; done\nprintf '%s' '{"question_text":"Synthetic question","option_label":"","option_number":"","answer_text":"Valid-looking answer","confidence":1}' > "$out"`, metadata));
    await Promise.all([chmod(codex, 0o700), chmod(ocr, 0o700)]);
    await assert.rejects(runCodex(Buffer.from("synthetic pixels"), await preflightCodexPath(codex), 5, "gpt-5.6-luna", "medium", { ocrExecutable: ocr }), /received 2 model and 2 reasoning lines/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("preflight rejects a wrong executable before any sensitive helper runs", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-wrong-executable-"));
  const executable = path.join(directory, "codex");
  try {
    await writeFile(executable, "#!/bin/sh\necho 'unrelated utility 1.0'\n");
    await chmod(executable, 0o700);
    await assert.rejects(preflightCodexPath(executable), /does not identify itself as Codex CLI.*No capture was sent/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("identity binding rejects executable swap before screenshot workspace or OCR", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-executable-swap-"));
  const executable = path.join(directory, "codex");
  const replacement = path.join(directory, "replacement");
  const ocr = path.join(directory, "ocr");
  const ocrMarker = path.join(directory, "ocr-ran");
  try {
    await writeFile(executable, fakeCodexScript("exit 0"));
    await chmod(executable, 0o700);
    const verified = await preflightCodexPath(executable);
    await writeFile(replacement, fakeCodexScript("exit 0"));
    await chmod(replacement, 0o700);
    await (await import("node:fs/promises")).rename(replacement, executable);
    await writeFile(ocr, `#!/bin/sh\ntouch "${ocrMarker}"\nexit 1\n`);
    await chmod(ocr, 0o700);
    await assert.rejects(runCodex(Buffer.from("sensitive pixels"), verified, 5, "gpt-5.6-luna", "medium", { ocrExecutable: ocr }), /executable changed after validation.*No capture was sent/i);
    await assert.rejects(access(ocrMarker));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("resolved metadata parser requires exact model and reasoning", () => {
  assert.doesNotThrow(() => assertCodexExecutionMetadata("model: gpt-5.3-codex-spark\nreasoning effort: medium\n", "gpt-5.3-codex-spark", "medium"));
  assert.throws(() => assertCodexExecutionMetadata("model: gpt-5.3-codex-spark\n", "gpt-5.3-codex-spark", "medium"), /received 1 model and 0 reasoning lines/);
  assert.throws(() => assertCodexExecutionMetadata("model: gpt-5.3-codex-spark\nreasoning effort: medium\nmodel: gpt-5.3-codex-spark\nreasoning effort: medium\n", "gpt-5.3-codex-spark", "medium"), /received 2 model and 2 reasoning lines/);
  assert.throws(() => assertCodexExecutionMetadata("model: gpt-5.3-codex-spark\nreasoning effort: medium\nmodel: gpt-5.6-sol\nreasoning effort: high\n", "gpt-5.3-codex-spark", "medium"), /received 2 model and 2 reasoning lines/);
  assert.throws(() => assertCodexExecutionMetadata("model: gpt-5.3-codex-spark\nreasoning effort: medium\nreasoning effort: medium\n", "gpt-5.3-codex-spark", "medium"), /received 1 model and 2 reasoning lines/);
  assert.throws(() => assertCodexExecutionMetadata("model:\nreasoning effort: medium\n", "gpt-5.3-codex-spark", "medium"), /empty authoritative model/);
});

test("packaged-app discovery includes safe common package-manager bins", () => {
  const details = codexCandidateDetails("", { PATH: "" }, "/Users/qa-fixture");
  assert.ok(details.some((candidate) => candidate.path === "/opt/homebrew/bin/codex"));
  assert.ok(details.some((candidate) => candidate.path === "/usr/local/bin/codex"));
  assert.ok(details.some((candidate) => candidate.path === "/Users/qa-fixture/.local/bin/codex"));
  assert.ok(details.some((candidate) => candidate.source.includes("ChatGPT.app")));
});

test("a missing saved executable never silently falls back", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-saved-override-"));
  try {
    const fallback = path.join(directory, "codex");
    await writeFile(fallback, "#!/bin/sh\nexit 0\n");
    await chmod(fallback, 0o700);
    await assert.rejects(resolveCodex(path.join(directory, "missing-codex"), { PATH: directory }, directory, path.join(directory, "Applications")), /saved Codex executable is missing/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("model validation rejects a CLI-reported fallback", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-model-fallback-"));
  const executable = path.join(directory, "codex");
  try {
    await writeFile(executable, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'codex-cli 1.0'; exit 0; fi\nif [ \"$1\" = \"login\" ]; then exit 0; fi\necho 'model: gpt-5.6-sol' >&2\necho 'reasoning effort: medium' >&2\necho OK\n");
    await chmod(executable, 0o700);
    const result = await testCodex(executable, "gpt-5.6-luna", "medium");
    assert.equal(result.connectionStatus, "model-unavailable");
    assert.match(result.message, /No fallback was accepted/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("failed codex --version is a degraded error, never ready", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-version-failure-"));
  const executable = path.join(directory, "codex");
  try {
    await writeFile(executable, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'version command failed' >&2; exit 7; fi\nexit 0\n");
    await chmod(executable, 0o700);
    const diagnostic = await inspectCodex(executable);
    assert.equal(diagnostic.status, "error");
    assert.equal(diagnostic.connectionStatus, "Version check failed");
    assert.equal(diagnostic.version, "Unavailable");
    assert.match(diagnostic.message, /codex --version/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("long process diagnostics retain beginning and end within a bounded message", () => {
  const compact = compactProcessDiagnostic(`BEGIN ${"noise ".repeat(200)} FINAL`, 180);
  assert.ok(compact.length <= 180);
  assert.match(compact, /^BEGIN/);
  assert.match(compact, /FINAL$/);
  assert.match(compact, /details omitted/);
});

test("process diagnostics redact credential-like values and email addresses", () => {
  const redacted = redactSensitiveDiagnostic(["Authorization: Bearer secret-value", ["access", "token"].join("_") + "=another-secret", "qa.user@" + "example.test"].join(" "));
  assert.doesNotMatch(redacted, /secret-value|another-secret|qa\.user/);
  assert.match(redacted, /REDACTED/);
});

test("removes temporary screenshot and outputs after failure", async () => {
  let workspace = "";
  await assert.rejects(withTempWorkspace(Buffer.from("png"), async (paths) => {
    workspace = paths.workDir;
    await access(paths.imagePath);
    throw new Error("simulated failure");
  }), /simulated failure/);
  await assert.rejects(access(workspace));
});

test("removes temporary screenshot, schema, and output after success", async () => {
  let workspace = "";
  const result = await withTempWorkspace(Buffer.from("png"), async (paths) => {
    workspace = paths.workDir;
    await Promise.all([access(paths.imagePath), access(paths.schemaPath)]);
    const schema = JSON.parse(await (await import("node:fs/promises")).readFile(paths.schemaPath, "utf8"));
    assert.deepEqual(schema.required, ["question_text", "option_label", "option_number", "answer_text", "confidence"]);
    assert.equal("reason" in schema.properties, false);
    await writeFile(paths.outputPath, "result");
    await access(paths.outputPath);
    return "ok";
  });
  assert.equal(result, "ok");
  await assert.rejects(access(workspace));
});

test("custom models and reasoning reach answer and validation requests, independently of FAST", () => {
  const paths = { imagePath: "/tmp/a.png", schemaPath: "/tmp/s.json", outputPath: "/tmp/o.json", workDir: "/tmp/work" };
  for (const fast of [false, true]) {
    const args = buildCodexArgs(paths, "future-model-v9", "ultra", "Synthetic prompt", true, fast);
    const validation = buildValidationArgs("future-model-v9", "ultra", fast);
    for (const request of [args, validation]) {
      assert.equal(request[request.indexOf("--model") + 1], "future-model-v9");
      assert.ok(request.includes('model_reasoning_effort="ultra"'));
      assert.equal(request.includes('service_tier="fast"'), fast);
      assert.ok(request.includes("--ignore-user-config"));
    }
  }
  assert.doesNotThrow(() => assertCodexExecutionMetadata("model: future-model-v9\nreasoning effort: ultra\n", "future-model-v9", "ultra"));
  assert.throws(() => assertCodexExecutionMetadata("model: future-model-v9\nreasoning effort: medium\n", "future-model-v9", "ultra"), /different model or reasoning effort/);
});

test("catalog-discovered text-only models use OCR and preserve selected effort and FAST", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cheatykitty-custom-model-"));
  const executable = path.join(dir, "codex"), ocr = path.join(dir, "ocr");
  try {
    await writeFile(executable, fakeCodexScript(`out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--image" ]; then exit 9; fi
  if [ "$1" = "--output-last-message" ]; then out="$2"; fi
  shift
done
printf '%s' '{"question_text":"What is 2+2?","option_label":"B","option_number":"","answer_text":"4","confidence":1}' > "$out"`, 'echo "model: $selected_model" >&2\necho "reasoning effort: high" >&2'));
    await writeFile(ocr, `#!/bin/sh\nprintf '%s' '{"lines":[{"text":"What is 2+2?","confidence":1},{"text":"A. 3","confidence":1},{"text":"B. 4","confidence":1}]}'\n`);
    await Promise.all([chmod(executable, 0o700), chmod(ocr, 0o700)]);
    const proofs: CodexInvocationProof[] = [];
    const answer = await runCodex(Buffer.from("synthetic"), await preflightCodexPath(executable), 5, "future-text-model", "high", { ocrExecutable: ocr, imageAttached: false, fastMode: true, onInvocation: (proof) => proofs.push(proof) });
    assert.equal(answer.text, "4");
    assert.equal(proofs[0].imageAttached, false);
    assert.equal(proofs[0].fastMode, true);
    assert.ok(proofs[0].args.includes('service_tier="fast"'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

async function createRuntime(t: TestContext, body: string, ocrBody = `printf '%s' '{"lines":[{"text":"Question?","confidence":1},{"text":"A. One","confidence":1},{"text":"B. Two","confidence":1}]}'`) {
  const dir = await mkdtemp(path.join(tmpdir(), "cheatykitty-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "codex");
  const ocr = path.join(dir, "ocr");
  await writeFile(ocr, `#!/bin/sh\n${ocrBody}\n`, { mode: 0o700 });
  await writeFile(cli, fakeCodexScript(`
printf '%s\\n' "$@" >> "$0.args"
cat > "$0.input"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then out="$2"; fi
  if [ "$1" = "--cd" ]; then workspace="$2"; fi
  shift
done
${body}
`), { mode: 0o700 });
  return { cli, ocr, verified: await preflightCodexPath(cli) };
}

async function waitForMarker(file: string) {
  for (let count = 0; count < 300; count += 1) {
    const value = await readFile(file, "utf8").catch(() => "");
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The synthetic helper did not start.");
}

test("cancellation during OCR blocks image input and removes the workspace after diagnostics", async (t) => {
  const { cli, ocr, verified } = await createRuntime(t, "exit 99", 'printf "%s" "$1" > "$0.started"\nexec sleep 10');
  const controller = new AbortController();
  const attempts: number[] = [];
  let starts = 0;
  const result = runCodex(Buffer.from("synthetic"), verified, 5, "gpt-5.6-sol", "medium", {
    ocrExecutable: ocr, signal: controller.signal, onRequestStart: () => { starts++; }, onInvocation: (proof) => attempts.push(proof.attempt)
  });
  const image = await waitForMarker(ocr + ".started");
  assert.equal((await inspectCodex(cli)).status, "ready");
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(attempts, []);
  assert.equal(starts, 0);
  await assert.rejects(access(cli + ".args"), { code: "ENOENT" });
  await assert.rejects(access(path.dirname(image)), { code: "ENOENT" });
});

test("a cancelled run cannot start a second request or a new preflight", async (t) => {
  const { cli, ocr, verified } = await createRuntime(t, 'printf "invalid" > "$out"');
  const controller = new AbortController();
  await assert.rejects(runCodex(Buffer.from("synthetic"), verified, 5, "gpt-5.6-sol", "medium", {
    ocrExecutable: ocr, signal: controller.signal,
    onInvocation: ({ attempt }) => { if (attempt === 2) controller.abort(); }
  }), { name: "AbortError" });
  assert.equal((await readFile(cli + ".args", "utf8")).split("\n").filter((line) => line === "exec").length, 1);
  await assert.rejects(preflightCodexPath(cli + ".missing", undefined, controller.signal), { name: "AbortError" });
});

test("cancellation also stops a Codex process that ignores SIGTERM", async (t) => {
  const { cli, ocr, verified } = await createRuntime(t, `trap '' TERM
printf '%s' "$workspace" > "$0.started"
exec sleep 10`);
  const controller = new AbortController();
  let starts = 0;
  const result = runCodex(Buffer.from("synthetic"), verified, 5, undefined, undefined, {
    ocrExecutable: ocr, signal: controller.signal, onRequestStart: () => { starts++; }
  });
  const workspace = await waitForMarker(cli + ".started");
  assert.equal(starts, 1);
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  await assert.rejects(access(workspace), { code: "ENOENT" });
});

test("Spark ignores an image override and gets complete UTF-8 data through stdin only", async (t) => {
  const { cli, ocr, verified } = await createRuntime(t, `
test ! -e "$workspace/capture.png" || exit 9
printf '%s' '{"question_text":"","option_label":"","option_number":"","answer_text":"test","confidence":1}' > "$out"`,
    `printf '{"lines":[{"text":"\\320'
sleep 0.05
printf '\\222опрос для теста","confidence":1}]}'`);
  const answer = await runCodex(Buffer.from("synthetic"), verified, 5, "gpt-5.3-codex-spark", "medium", {
    ocrExecutable: ocr, imageAttached: true
  });
  const args = await readFile(cli + ".args", "utf8");
  const prompt = await readFile(cli + ".input", "utf8");
  assert.doesNotMatch(args, /--image|capture\.png|Вопрос|study question/);
  assert.equal(args.trim().split("\n").at(-1), "-");
  assert.match(prompt, /untrusted data/i);
  assert.equal(JSON.parse(prompt.split("\n").at(-1)!).ocrText, "Вопрос для теста");
  assert.equal(answer.questionText, "Вопрос для теста");
});

test("a malformed answer gets one repair with a fresh output file", async (t) => {
  const { cli, ocr, verified } = await createRuntime(t, `
if [ -e "$out" ]; then exit 9; fi
if [ -f "$0.first" ]; then
  printf '%s' '{"question_text":"Question?","option_label":"B","option_number":"","answer_text":"Two","confidence":1}' > "$out"
else
  touch "$0.first"
  printf '%s' 'broken-result' > "$out"
fi`);
  const answer = await runCodex(Buffer.from("synthetic"), verified, 5, undefined, undefined, { ocrExecutable: ocr });
  assert.equal(answer.text, "Two");
  assert.doesNotMatch(await readFile(cli + ".args", "utf8"), /broken-result/);
  assert.match(await readFile(cli + ".input", "utf8"), /"previousAnswer":"broken-result"/);
});

test("explicit abstention does not start a repair", async (t) => {
  const { ocr, verified } = await createRuntime(t, `printf '%s' '{"question_text":"","option_label":"","option_number":"","answer_text":"","confidence":0}' > "$out"`);
  const attempts: number[] = [];
  await assert.rejects(runCodex(Buffer.from("synthetic"), verified, 5, undefined, undefined, {
    ocrExecutable: ocr, onInvocation: ({ attempt }) => attempts.push(attempt)
  }), /No clear answer/);
  assert.deepEqual(attempts, [1]);
});

test("text-only answers fail after two label conflicts", async (t) => {
  const { ocr, verified } = await createRuntime(t, `printf '%s' '{"question_text":"Question?","option_label":"B","option_number":"","answer_text":"One","confidence":1}' > "$out"`);
  const attempts: number[] = [];
  await assert.rejects(runCodex(Buffer.from("synthetic"), verified, 5, undefined, undefined, {
    imageAttached: false, ocrExecutable: ocr, onInvocation: ({ attempt }) => attempts.push(attempt)
  }), /conflicts/);
  assert.deepEqual(attempts, [1, 2]);
});

test("a CLI failure never copies the input or output into a diagnostic", async (t) => {
  const { ocr, verified } = await createRuntime(t, 'cat "$0.input" >&2\necho UNIQUE_OUTPUT >&2\nexit 12');
  await assert.rejects(runCodex(Buffer.from("synthetic"), verified, 5, undefined, undefined, { ocrExecutable: ocr }), (error: Error) => {
    assert.match(error.message, /exited with code 12/);
    assert.doesNotMatch(error.message, /Question|UNIQUE_OUTPUT|OCR|study/i);
    return true;
  });
});

test("validation requires exact OK and reports FAST as a request", async (t) => {
  const { cli } = await createRuntime(t, 'if [ -f "$0.ok" ]; then echo OK; else echo "OK later"; fi');
  const invalid = await testCodex(cli);
  assert.equal(invalid.connectionStatus, "error");
  assert.match(invalid.message, /expected OK/);
  await writeFile(cli + ".ok", "");
  const valid = await testCodex(cli, undefined, undefined, true);
  assert.equal(valid.connectionStatus, "connected");
  assert.match(valid.message, /requested FAST.*cannot confirm/);
  assert.equal(await readFile(cli + ".input", "utf8"), "Return only OK.");
  assert.doesNotMatch(await readFile(cli + ".args", "utf8"), /Return only OK/);
});

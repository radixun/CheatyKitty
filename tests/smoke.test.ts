import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { captureProofEnvironment, runCaptureTool, startChild, stopChild, verifyProofEvents, withTestProfile } from "../scripts/test-session.mjs";
import { verifyCaptureProof } from "../src/capture-session";

test("source smoke resolves the lazy Electron runtime through its package entry point", async () => {
  const script = await readFile("scripts/smoke.mjs", "utf8");
  assert.match(script, /await import\("electron"\)/);
  assert.doesNotMatch(script, /node_modules\/electron\/dist/);
});

test("source and packaged smoke use temporary profiles and require a ready overlay", async () => {
  const { runSmoke } = await import("../scripts/smoke.mjs");
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-smoke-test-"));
  const executable = path.join(directory, "fixture.cjs");
  const marker = path.join(directory, "profile");
  try {
    const fixture = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const profile = process.argv[2].slice("--user-data-dir=".length);
const root = path.dirname(profile);
assert.equal(process.env.HOME, root);
assert.equal(process.env.CFFIXED_USER_HOME, root);
assert.equal(process.env.CHEATYKITTY_SMOKE, "1");
assert.equal(process.env.CHEATYKITTY_HOTKEY_PROOF_TRIGGER, undefined);
assert.equal(process.env.CODEX_PATH, undefined);
const settings = JSON.parse(fs.readFileSync(path.join(profile, "settings.json"), "utf8"));
assert.equal(settings.interactionMode, "manual");
assert.equal(path.dirname(settings.codexPath), root);
fs.writeFileSync(${JSON.stringify(marker)}, root);
`;
    await writeFile(executable, fixture + 'fs.writeFileSync(process.env.CHEATYKITTY_SMOKE_READY_FILE, "ready");', { mode: 0o700 });
    for (const packaged of [true, false]) {
      await runSmoke(executable, packaged);
      await assert.rejects(access(await readFile(marker, "utf8")), { code: "ENOENT" });
    }
    await writeFile(executable, fixture);
    await assert.rejects(runSmoke(executable, true), /did not confirm/);
    await assert.rejects(access(await readFile(marker, "utf8")), { code: "ENOENT" });
    await writeFile(executable, fixture + 'console.error("private fixture text"); process.exit(1);');
    await assert.rejects(runSmoke(executable, false), (error: Error) => {
      assert.doesNotMatch(error.message, /private fixture/);
      return true;
    });
    await assert.rejects(access(await readFile(marker, "utf8")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("packaged checks bind every Codex attempt to the verified display and exact PNG", () => {
  const bytes = Buffer.from("synthetic capture");
  const expected = captureProofEnvironment(17, bytes);
  const event = { displayId: 17, captureSha256: verifyCaptureProof(bytes, 17, expected) };
  assert.deepEqual(expected, {
    CHEATYKITTY_REQUIRE_CAPTURE_PROOF: "1",
    CHEATYKITTY_EXPECTED_DISPLAY_ID: "17",
    CHEATYKITTY_EXPECTED_CAPTURE_SHA256: createHash("sha256").update(bytes).digest("hex")
  });
  assert.doesNotThrow(() => verifyProofEvents([event, event], expected));
  assert.throws(() => verifyProofEvents([], expected));
  assert.throws(() => verifyProofEvents([event, { ...event, displayId: 18 }], expected));
  assert.throws(() => verifyProofEvents([{ displayId: 17 }, event], expected));
  assert.throws(() => verifyCaptureProof(bytes, 18, expected));
  assert.throws(() => verifyCaptureProof(Buffer.from("different"), 17, expected));
  assert.throws(() => verifyCaptureProof(bytes, 17, { CHEATYKITTY_REQUIRE_CAPTURE_PROOF: "1" }));
  for (const invalid of [undefined, 0, -1, 0x100000000, 1.5, "17"]) {
    assert.throws(() => captureProofEnvironment(invalid, bytes));
  }
});

test("capture checks remove test files, stop their children and hide failed helper output", async () => {
  let root = "";
  await withTestProfile("capture-test", async ({ directory, env }: { directory: string; env: NodeJS.ProcessEnv }) => {
    root = directory;
    await writeFile(path.join(root, "fixture.png"), "synthetic");
    const child = await startChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"], env);
    await stopChild(child);
    assert.ok(child.signalCode || child.exitCode !== null);
    await assert.rejects(runCaptureTool(process.execPath, ["-e", 'console.log("fixture image"); console.error("fixture OCR"); process.exit(1)'], { env }), (error: Error) => {
      assert.match(error.message, /capture check failed/);
      assert.doesNotMatch(error.message, /fixture/);
      assert.equal("stdout" in error || "stderr" in error, false);
      return true;
    });
  });
  await assert.rejects(access(root), { code: "ENOENT" });
});

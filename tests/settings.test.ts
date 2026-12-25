import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS, loadSettingsWithFallback, sanitizeSettings, saveSettings } from "../src/settings";

const providerId = "6a1a0b0c-1234-4d21-9aed-1000000000de";
const unavailable = { settings: { ...DEFAULT_SETTINGS, providerId: "missing", textOnly: true }, migrated: false };

async function fixture(t: TestContext) {
  const primary = await mkdtemp(path.join(tmpdir(), "cheatykitty-settings-"));
  t.after(() => rm(primary, { recursive: true, force: true }));
  const legacy = path.join(primary, "legacy");
  await mkdir(legacy);
  return {
    primary, file: path.join(primary, "settings.json"), oldFile: path.join(legacy, "settings.json"),
    load: () => loadSettingsWithFallback(primary, legacy)
  };
}

test("migrates settings without model and interval to Luna medium and five seconds", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-settings-"));
  try {
    await writeFile(path.join(directory, "settings.json"), JSON.stringify({ codexPath: " /bin/codex ", timeoutSeconds: 45, captureMode: "area" }));
    const loaded = await loadSettingsWithFallback(directory, path.join(directory, "former-product"));
    assert.equal(loaded.migrated, false);
    assert.deepEqual(loaded.settings, { providerId: "codex", codexPath: "/bin/codex", timeoutSeconds: 45, captureMode: "area", model: "gpt-5.6-luna", reasoningEffort: "medium", fastMode: false, textOnly: false, autoIntervalSeconds: 5, overlayOpacity: 1, interactionMode: "manual", manualShortcut: "CommandOrControl+Shift+Space", resultLayout: "question-answer" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("sanitizes and persists a selected model", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-settings-"));
  try {
    const saved = await saveSettings(directory, { providerId: "codex", codexPath: "  /bin/codex ", timeoutSeconds: 999, captureMode: "display", model: "gpt-5.6-sol", reasoningEffort: "medium", fastMode: false, textOnly: false, autoIntervalSeconds: 11, overlayOpacity: .63, interactionMode: "manual", manualShortcut: "CommandOrControl+Shift+Space", resultLayout: "answer-only" });
    assert.deepEqual(saved, { providerId: "codex", codexPath: "/bin/codex", timeoutSeconds: 300, captureMode: "display", model: "gpt-5.6-sol", reasoningEffort: "medium", fastMode: false, textOnly: false, autoIntervalSeconds: 11, overlayOpacity: .63, interactionMode: "manual", manualShortcut: "CommandOrControl+Shift+Space", resultLayout: "answer-only" });
    assert.equal(JSON.parse(await readFile(path.join(directory, "settings.json"), "utf8")).model, "gpt-5.6-sol");
    assert.equal((await loadSettingsWithFallback(directory, path.join(directory, "former-product"))).settings.overlayOpacity, .63);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("sanitizeSettings defaults missing or invalid fields", () => {
  assert.deepEqual(sanitizeSettings({}), { providerId: "codex", codexPath: "", timeoutSeconds: 90, captureMode: "display", model: "gpt-5.6-luna", reasoningEffort: "medium", fastMode: false, textOnly: false, autoIntervalSeconds: 5, overlayOpacity: 1, interactionMode: "manual", manualShortcut: "CommandOrControl+Shift+Space", resultLayout: "question-answer" });
});

test("sanitizes opacity and migrates legacy executable property", () => {
  assert.equal(sanitizeSettings({ overlayOpacity: .1 }).overlayOpacity, .25);
  assert.equal(sanitizeSettings({ overlayOpacity: 4 }).overlayOpacity, 1);
  assert.equal(sanitizeSettings({ overlayOpacity: "0.734" } as never).overlayOpacity, .73);
  assert.equal(sanitizeSettings({ codexExecutable: " /legacy/codex " } as never).codexPath, "/legacy/codex");
});

test("Auto capture is mutually exclusive with area selection", () => {
  const settings = sanitizeSettings({ interactionMode: "auto", captureMode: "area" });
  assert.equal(settings.interactionMode, "auto");
  assert.equal(settings.captureMode, "display");
});

test("preserves arbitrary models and clamps Auto interval to 3..15", () => {
  assert.equal(sanitizeSettings({ model: "" }).model, "gpt-5.6-luna");
  assert.equal(sanitizeSettings({ model: "gpt-5.4" }).model, "gpt-5.4");
  assert.equal(sanitizeSettings({ model: "gpt-5.3-codex-spark" }).model, "gpt-5.3-codex-spark");
  assert.equal(sanitizeSettings({ autoIntervalSeconds: 1 }).autoIntervalSeconds, 3);
  assert.equal(sanitizeSettings({ autoIntervalSeconds: 99 }).autoIntervalSeconds, 15);
  assert.equal(sanitizeSettings({ autoIntervalSeconds: 8.6 }).autoIntervalSeconds, 9);
});

test("falls back to legacy product userData once, but clears the old-machine executable", async () => {
  const primary = await mkdtemp(path.join(tmpdir(), "cheatykitty-primary-"));
  const legacy = await mkdtemp(path.join(tmpdir(), "cheatykitty-legacy-"));
  try {
    await writeFile(path.join(legacy, "settings.json"), JSON.stringify({ providerId: "codex", codexPath: "/old-machine/bin/codex", model: "gpt-5.6-sol", autoIntervalSeconds: 12 }));
    const loaded = await loadSettingsWithFallback(primary, legacy);
    assert.equal(loaded.migrated, true);
    assert.equal(loaded.settings.model, "gpt-5.6-sol");
    assert.equal(loaded.settings.autoIntervalSeconds, 12);
    assert.equal(loaded.settings.codexPath, "");
    await readFile(path.join(legacy, "settings.json"), "utf8");
  } finally { await Promise.all([rm(primary, { recursive: true, force: true }), rm(legacy, { recursive: true, force: true })]); }
});

test("the first start uses the defaults when both settings files are absent", async (t) => {
  const { load } = await fixture(t);
  assert.deepEqual(await load(), { settings: DEFAULT_SETTINGS, migrated: false });
});

test("invalid settings never select Codex or import a previous connection", async (t) => {
  const { file, oldFile, load } = await fixture(t);
  await writeFile(oldFile, JSON.stringify({ model: "gpt-5.6-sol" }));
  const invalidEncoding = Buffer.concat([Buffer.from('{"model":"'), Buffer.from([255]), Buffer.from('"}')]);
  for (const raw of ["{not-json", "null", "[]", "false", "42", '"codex"', invalidEncoding]) {
    await writeFile(file, raw);
    assert.deepEqual(await load(), unavailable);
  }
});

test("a read error on the primary file blocks migration", async (t) => {
  const { file, oldFile, load } = await fixture(t);
  await writeFile(oldFile, JSON.stringify({ providerId: "codex" }));
  await mkdir(file);
  assert.deepEqual(await load(), unavailable);
});

test("EACCES on the primary settings file disables capture", { skip: process.getuid?.() === 0 }, async (t) => {
  const { file, oldFile, load } = await fixture(t);
  await writeFile(oldFile, JSON.stringify({ providerId: "codex" }));
  await writeFile(file, JSON.stringify({ providerId, textOnly: true }));
  await chmod(file, 0);
  try {
    await assert.rejects(readFile(file), { code: "EACCES" });
    assert.deepEqual(await load(), unavailable);
  } finally { await chmod(file, 0o600); }
});

test("invalid provider IDs and invalid OCR settings disable capture", async (t) => {
  const { file, oldFile, load } = await fixture(t);
  await writeFile(oldFile, JSON.stringify({ providerId: "codex" }));
  for (const id of ["", null, 2, "CODEX", "missing", "unknown", "-".repeat(36), providerId.toUpperCase(), providerId + " "]) {
    await writeFile(file, JSON.stringify({ providerId: id, textOnly: false, interactionMode: "auto", model: "custom" }));
    assert.deepEqual(await load(), unavailable);
  }
  for (const textOnly of [0, "true", "false", null, {}, []]) {
    for (const id of [providerId, "codex", undefined]) {
      await writeFile(file, JSON.stringify({ providerId: id, textOnly }));
      assert.deepEqual(await load(), unavailable);
    }
  }
  for (const partial of [{ providerId }, { recentModels: { [providerId]: "custom" } }]) {
    await writeFile(file, JSON.stringify(partial));
    assert.deepEqual(await load(), unavailable);
  }
});

test("a broken legacy file does not count as a migration or first start", async (t) => {
  const { oldFile, load } = await fixture(t);
  await writeFile(oldFile, "{");
  assert.deepEqual(await load(), unavailable);
  await writeFile(oldFile, JSON.stringify({ textOnly: "yes" }));
  assert.deepEqual(await load(), unavailable);
});

test("the API selection, image policy and recent models survive a restart", async (t) => {
  const { primary, load } = await fixture(t);
  const model = "Organization/Custom_Model:latest";
  const recentModels = { [providerId]: model, codex: "gpt-5.6-sol" };
  for (const textOnly of [true, false]) {
    const settings = { ...DEFAULT_SETTINGS, providerId, model, textOnly, recentModels, timeoutSeconds: 133 };
    assert.deepEqual(await saveSettings(primary, settings), settings);
    assert.deepEqual(await load(), { settings, migrated: false });
  }
});

test("a key in the active model disables capture and keys in recent models are removed", async (t) => {
  const { primary, file, load } = await fixture(t);
  const marker = "sk-" + "x".repeat(24);
  for (const id of [providerId, "codex"]) {
    await writeFile(file, JSON.stringify({ providerId: id, textOnly: false, model: marker }));
    assert.deepEqual(await load(), unavailable);
  }
  const settings = { ...DEFAULT_SETTINGS, providerId, textOnly: true, model: "org/test", recentModels: { [providerId]: "org/test" } };
  const saved = await saveSettings(primary, { ...settings, recentModels: { ...settings.recentModels, codex: marker } });
  assert.deepEqual(saved, settings);
  assert.deepEqual(await load(), { settings, migrated: false });
  assert.ok(!(await readFile(file, "utf8")).includes(marker));
  assert.deepEqual(await saveSettings(primary, { ...settings, model: marker }), unavailable.settings);
  assert.ok(!(await readFile(file, "utf8")).includes(marker));
});

test("new model IDs, reasoning levels and FAST survive a save/load round trip", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-model-settings-"));
  try {
    const requested = sanitizeSettings({ model: " future-model-v9 ", reasoningEffort: " ULTRA ", fastMode: true, textOnly: true });
    const saved = await saveSettings(directory, requested);
    const loaded = await loadSettingsWithFallback(directory, path.join(directory, "legacy"));
    assert.equal(loaded.settings.model, "future-model-v9");
    assert.equal(loaded.settings.reasoningEffort, "ultra");
    assert.equal(loaded.settings.fastMode, true);
    assert.equal(loaded.settings.textOnly, true);
    assert.deepEqual(loaded.settings, saved);
    assert.equal(sanitizeSettings({ fastMode: "true" } as never).fastMode, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

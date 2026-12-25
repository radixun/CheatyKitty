import test from "node:test";
import assert from "node:assert/strict";
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { preflightCodexPath } from "../src/codex";
import { listCodexModels, parseCatalogModels, shouldAttachImage } from "../src/model-catalog";

test("catalog preserves future model IDs, effort levels, tiers and input capabilities", () => {
  const models = parseCatalogModels([{ model: "future-v12", supportedReasoningEfforts: [{ reasoningEffort: "future-effort", description: "New level" }], inputModalities: ["text"], serviceTiers: [{ id: "priority", name: "Fast", description: "Faster" }] }, { model: "older-model" }, null]);
  assert.equal(models[0].model, "future-v12");
  assert.equal(models[0].reasoningEfforts[0].effort, "future-effort");
  assert.deepEqual(models[0].inputModalities, ["text"]);
  assert.equal(models[0].serviceTiers[0].id, "priority");
  assert.deepEqual(models[1].inputModalities, ["text", "image"]);
  assert.throws(() => parseCatalogModels({}), /invalid model catalog/);
});

test("model discovery completes the handshake, follows pages, and starts no turns", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-catalog-"));
  const executable = path.join(directory, "codex");
  try {
    await writeFile(executable, `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('codex-cli 1.0.0'); process.exit(0); }
if (process.argv[2] === 'login') process.exit(0);
const readline = require('node:readline'); let initialized = false;
const send = (id, result) => process.stdout.write(JSON.stringify({id, result})+'\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    if (request.params.clientInfo.version !== '${require("../package.json").version}') process.exit(8);
    send(request.id, {});
  }
  else if (request.method === 'initialized') initialized = true;
  else if (request.method === 'model/list' && initialized) send(request.id, { data: [{model: request.params.cursor ? 'future-two' : 'future-one'}], nextCursor: request.params.cursor ? null : 'page-two' });
  else process.exit(9);
});
`, { mode: 0o700 });
    await chmod(executable, 0o700);
    const models = await listCodexModels(await preflightCodexPath(executable));
    assert.deepEqual(models.map((model) => model.model), ["future-one", "future-two"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Spark stays text-only across missing, old and contradictory catalogs", () => {
  const spark = "gpt-5.3-codex-spark";
  const models = parseCatalogModels([
    { model: spark }, { model: spark, inputModalities: ["text", "image"] },
    { model: "custom", inputModalities: ["text", "image"] }, { model: "custom", inputModalities: ["text"] },
    { model: "vision", inputModalities: ["text", "image"] }
  ]);
  assert.equal(shouldAttachImage(spark, []), false);
  assert.equal(shouldAttachImage(spark, models), false);
  assert.equal(shouldAttachImage("5.3 Codex Spark", models), false);
  assert.equal(shouldAttachImage("custom", models), false);
  assert.equal(shouldAttachImage("vision", models), true);
  assert.equal(shouldAttachImage("unknown", []), true);
  assert.deepEqual(models[0].inputModalities, ["text"]);
  assert.deepEqual(models[1].inputModalities, ["text"]);
});

test("discovery preserves a character split between JSON chunks", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-catalog-utf8-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = path.join(directory, "codex");
  await writeFile(cli, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 1.0.0"; exit 0; fi
if [ "$1" = "login" ]; then exit 0; fi
read -r request
echo '{"id":0,"result":{}}'
read -r initialized
read -r request
printf '{"id":1,"result":{"data":[{"model":"test","displayName":"\\320'
sleep 0.05
printf '\\234одель"}]}}\\n'
`, { mode: 0o700 });
  const result = await listCodexModels(await preflightCodexPath(cli));
  assert.equal(result[0].displayName, "Модель");
});

test("cancellation stops model discovery and excludes process diagnostics", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "cheatykitty-catalog-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = path.join(directory, "codex");
  await writeFile(cli, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 1.0.0"; exit 0; fi
if [ "$1" = "login" ]; then exit 0; fi
read -r request
echo SYNTHETIC_DIAGNOSTIC >&2
if [ -e "$0.started" ]; then echo '{"id":0,"error":{"message":"SYNTHETIC_DIAGNOSTIC"}}'; exit 0; fi
touch "$0.started"
exec sleep 10
`, { mode: 0o700 });
  const verified = await preflightCodexPath(cli);
  const controller = new AbortController();
  const result = listCodexModels(verified, controller.signal);
  for (let count = 0; count < 300; count += 1) {
    if (await access(cli + ".started").then(() => true, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  await access(cli + ".started");
  await assert.rejects(listCodexModels(verified), (error: Error) => {
    assert.match(error.message, /catalog/);
    assert.doesNotMatch(error.message, /SYNTHETIC_DIAGNOSTIC/);
    return true;
  });
});

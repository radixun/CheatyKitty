import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ProviderStore } from "../src/provider-store";
import type { ProviderDraft } from "../src/provider-types";

// This fake keeps its payloads in memory. Files contain only opaque test references.
class FakeStorage {
  available = true;
  rotate = false;
  calls = 0;
  failure = "";
  readonly values = new Map<string, string>();

  async isAsyncEncryptionAvailable() { this.calls++; return this.available; }
  async encryptStringAsync(value: string) {
    if (this.failure) throw new Error(this.failure);
    const id = randomUUID();
    this.values.set(id, value);
    return Buffer.from(id);
  }
  async decryptStringAsync(bytes: Buffer) {
    if (this.failure) throw new Error(this.failure);
    const result = this.values.get(bytes.toString());
    if (!result) throw new Error("Missing test value");
    return { result, shouldReEncrypt: this.rotate };
  }
}

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "cheatykitty-provider-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "profile");
  const file = path.join(dir, "providers.json");
  const storage = new FakeStorage();
  const store = new ProviderStore(dir, storage);
  const draft: ProviderDraft = {
    name: " Study ", kind: "openai", baseUrl: "https://API.example.test:443/v1/",
    auth: "bearer", images: "auto", apiKey: randomUUID()
  };
  return { root, dir, file, storage, store, draft };
}

test("the public profile omits the key and the store can resolve it after reopening", async (t) => {
  const { dir, file, storage, store, draft } = await setup(t);
  assert.deepEqual(await store.list(), []);
  const saved = await store.save(draft);
  assert.match(saved.id, /^[\da-f-]{36}$/);
  assert.deepEqual(saved, { id: saved.id, name: "Study", kind: "openai", baseUrl: "https://api.example.test/v1", auth: "bearer", images: "auto" });
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ["providers.json"]);
  const text = await readFile(file, "utf8");
  assert.ok(!text.includes(draft.apiKey!) && !text.includes("apiKey"));
  const reopened = new ProviderStore(dir, storage);
  const calls = storage.calls;
  assert.deepEqual(await reopened.list(), [saved]);
  assert.equal(storage.calls, calls);
  const resolved = await reopened.resolve(saved.id);
  assert.equal(resolved.key === draft.apiKey, true);
  assert.deepEqual(resolved.provider, saved);
  storage.available = false;
  const before = storage.calls;
  await reopened.remove(saved.id);
  assert.equal(storage.calls, before);
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.resolve(saved.id), /does not exist/);
  await assert.rejects(store.save(saved), /does not exist/);
});

test("separate application data folders isolate connections", async (t) => {
  const { root, storage, store, draft } = await setup(t);
  assert.throws(() => new ProviderStore("", storage), /absolute/);
  assert.throws(() => new ProviderStore("relative", storage), /absolute/);
  const saved = await store.save(draft);
  const other = new ProviderStore(path.join(root, "other"), storage);
  assert.deepEqual(await other.list(), []);
  await assert.rejects(other.resolve(saved.id), /does not exist/);
  const second = await other.save({ ...draft, apiKey: randomUUID() });
  assert.notEqual(saved.id, second.id);
  await other.remove(second.id);
  assert.deepEqual(await store.list(), [saved]);
});

test("Go always uses the fixed endpoint and bearer header", async (t) => {
  const { store, draft } = await setup(t);
  const go = await store.save({ ...draft, kind: "go", baseUrl: "http://localhost:3333", auth: "none" });
  assert.equal(go.baseUrl, "https://opencode.ai/inference/go");
  assert.equal(go.auth, "bearer");
  assert.equal((await store.resolve(go.id)).key === draft.apiKey, true);
});

test("explicit no authentication supports loopback and open HTTPS gateways without Keychain", async (t) => {
  const { store, draft, storage } = await setup(t);
  storage.available = false;
  for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "[::1]"]) {
    const baseUrl = `http://${host}:11434/v1`;
    const local = await store.save({ ...draft, name: host, baseUrl, auth: "none", apiKey: "" });
    assert.deepEqual(await store.resolve(local.id), { provider: local, key: "" });
    await assert.rejects(store.save({ ...local, apiKey: randomUUID() }), /Remove the API key/);
    await assert.rejects(store.save({ ...local, auth: "bearer" }), /API key/);
  }
  const open = await store.save({ ...draft, auth: "none", apiKey: "" });
  assert.equal(open.baseUrl, "https://api.example.test/v1");
  assert.deepEqual(await store.resolve(open.id), { provider: open, key: "" });
  await assert.rejects(store.save({ ...open, baseUrl: "http://api.example.test" }), /HTTPS/);
  await assert.rejects(store.save({ ...open, apiKey: randomUUID() }), /Remove the API key/);
  assert.equal(storage.calls, 0);
});

test("invalid addresses, credentials and endpoint path changes are rejected before encryption", async (t) => {
  const { store, draft, storage } = await setup(t);
  for (const baseUrl of [
    "", "example.test", "file:///v1", "http://api.example.test", "http://localhost.example.test",
    "http://127.0.0.1.example.test", "http://127.1", "http://2130706433", "http://[::2]", "https://example.test:0",
    "https://user:pass@example.test", "https://@example.test", "https://example.test?", "https://example.test#",
    "https://example.test/v1?query=value", "https://example.test/v1#fragment", "https://example.test/v1/../v2",
    "https://example.test/v1/%2e%2e/v2", "https://example.test/v1/%252f", "https://example.test//admin",
    "https://example.test/a\\b", "https://exam\nple.test", `https://example.test/${draft.apiKey}`
  ]) await assert.rejects(store.save({ ...draft, baseUrl }));
  for (const name of ["", "Codex", "Codex CLI", "  cOdEX  cli ", "A\nB", "A\u202eB", draft.apiKey!]) {
    await assert.rejects(store.save({ ...draft, name }));
  }
  for (const apiKey of [undefined, "", "   ", "a\r\nb", "a".repeat(8193)]) await assert.rejects(store.save({ ...draft, apiKey }));
  for (const field of ["kind", "auth", "images"]) await assert.rejects(store.save({ ...draft, [field]: "unknown" }));
  for (const id of ["codex", "", "a".repeat(36), "../example", randomUUID()]) {
    await assert.rejects(store.save({ ...draft, id }));
    await assert.rejects(store.resolve(id));
    await assert.rejects(store.remove(id));
  }
  assert.equal(storage.calls, 0);
  assert.deepEqual(await store.list(), []);
});

test("a profile can retain a key only on the same address, protocol and header", async (t) => {
  const { store, draft, storage } = await setup(t);
  const created = await store.save(draft);
  const updated = await store.save({ ...created, name: "Renamed", images: "text", apiKey: "" });
  assert.equal((await store.resolve(created.id)).key === draft.apiKey, true);
  const calls = storage.calls;
  for (const change of [
    { baseUrl: "https://elsewhere.example.test/v1" }, { baseUrl: "https://api.example.test/v2" },
    { kind: "responses" as const }, { kind: "go" as const }, { auth: "api-key" as const }
  ]) await assert.rejects(store.save({ ...updated, ...change }), /API key/);
  assert.equal(storage.calls, calls);
  assert.deepEqual(await store.list(), [updated]);
  const replacement = randomUUID();
  const next = await store.save({ ...updated, kind: "gemini", baseUrl: "https://example.test/v1beta/", auth: "x-goog-api-key", apiKey: replacement });
  assert.equal(next.baseUrl, "https://example.test/v1beta");
  assert.equal((await store.resolve(next.id)).key === replacement, true);
  const noAuth = await store.save({ ...next, baseUrl: "http://localhost:5000", auth: "none" });
  assert.equal((await store.resolve(noAuth.id)).key, "");
});

test("Keychain failures do not leak data or overwrite the saved profile", async (t) => {
  const { store, draft, storage, dir, file } = await setup(t);
  storage.available = false;
  await assert.rejects(store.save(draft), /Keychain/);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  storage.available = true;
  const saved = await store.save(draft);
  const before = await readFile(file, "utf8");
  storage.available = false;
  await assert.rejects(store.resolve(saved.id), /Keychain/);
  await assert.rejects(store.save({ ...saved, name: "Edit" }), /Keychain/);
  storage.available = true;
  storage.failure = draft.apiKey!;
  for (const operation of [store.resolve(saved.id), store.save({ ...saved, apiKey: randomUUID() })]) {
    await assert.rejects(operation, (error: Error) => !error.message.includes(storage.failure) && error.message.includes("Keychain"));
  }
  assert.equal((await readFile(file, "utf8")) === before, true);
  assert.deepEqual(await readdir(dir), ["providers.json"]);
  assert.deepEqual(await store.list(), [saved]);
});

test("rotation replaces the encrypted reference after checking its context", async (t) => {
  const { store, draft, storage, file } = await setup(t);
  const saved = await store.save(draft);
  const before = await readFile(file, "utf8");
  storage.rotate = true;
  assert.equal((await store.resolve(saved.id)).key === draft.apiKey, true);
  assert.notEqual(await readFile(file, "utf8"), before);
  storage.rotate = false;
  assert.equal((await store.resolve(saved.id)).key === draft.apiKey, true);
});

test("a ciphertext cannot move to another connection or destination", async (t) => {
  const { store, draft, file } = await setup(t);
  const saved = await store.save(draft);
  await store.save({ ...draft, name: "Second", apiKey: randomUUID() });
  const original = JSON.parse(await readFile(file, "utf8"));
  for (const change of [
    { baseUrl: "https://attacker.example.test/v1" }, { auth: "api-key" }, { kind: "responses" }, { images: "image" }
  ]) {
    const data = structuredClone(original);
    Object.assign(data.profiles[0].provider, change);
    await writeFile(file, JSON.stringify(data));
    await assert.rejects(store.resolve(saved.id), /Keychain/);
    await assert.rejects(store.save(data.profiles[0].provider), /Keychain/);
  }
  original.profiles[0].sealedKey = original.profiles[1].sealedKey;
  await writeFile(file, JSON.stringify(original));
  await assert.rejects(store.resolve(saved.id), /Keychain/);
});

test("corrupt files and links fail closed without losing the previous data", async (t) => {
  const { store, draft, file, root } = await setup(t);
  await store.save(draft);
  const data = JSON.parse(await readFile(file, "utf8"));
  for (const contents of ["{", "{}", JSON.stringify({ ...data, profiles: [...data.profiles, ...data.profiles] }),
    JSON.stringify({ ...data, profiles: [{ ...data.profiles[0], unexpected: "private" }] })]) {
    await writeFile(file, contents);
    await assert.rejects(store.list(), /Cannot read/);
    await assert.rejects(store.save({ ...draft, name: "Other" }), /Cannot read/);
    assert.equal((await readFile(file, "utf8")) === contents, true);
  }
  await writeFile(file, JSON.stringify(data));
  await chmod(file, 0o644);
  await assert.rejects(store.list(), /Cannot read/);
  const target = path.join(root, "target");
  await writeFile(target, JSON.stringify(data), { mode: 0o600 });
  await rm(file);
  await symlink(target, file);
  await assert.rejects(store.list(), /Cannot read/);
});

test("parallel edits preserve profiles and reject duplicate names", async (t) => {
  const { store, draft, storage, dir } = await setup(t);
  const other = new ProviderStore(dir, storage);
  const results = await Promise.allSettled([store.save(draft), other.save({ ...draft, name: "sTuDy" })]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected"]);
  const second = await other.save({ ...draft, name: "Second", kind: "anthropic", auth: "x-api-key" });
  await Promise.all([store.remove(second.id), other.save({ ...draft, name: "Third" })]);
  assert.deepEqual((await store.list()).map((item) => item.name), ["Study", "Third"]);
});

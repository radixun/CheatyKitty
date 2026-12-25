import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import type { CatalogModel } from "../src/model-catalog";
import { directImageAllowed, ProviderService, validateModel } from "../src/provider-service";
import type { ProviderConnection, ProviderDraft } from "../src/provider-types";
import { DEFAULT_SETTINGS } from "../src/settings";

const signal = () => new AbortController().signal;
const image = Buffer.from([0, 7, 42, 255]);
const model = "example-vision";
const catalog = (id = model) => Response.json({ data: [{ id, type: "chat", input_modalities: ["text", "image"] }] });
const chat = (content: string) => Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] });
const question = "Which number follows three?";
const answer = JSON.stringify({ question_text: question, option_label: "", option_number: "", answer_text: "Four", confidence: 1 });
// A null byte prevents a real process from starting if the mock is absent.
const ocr = "\0synthetic-ocr";

function fakeOcr(t: TestContext, readable = true) {
  const files: string[] = [];
  t.mock.method(childProcess, "spawn", (file: string, args: string[]) => {
    assert.equal(file, ocr);
    files.push(args[0]);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({ lines: readable ? [{ text: question }] : [] }));
      child.stderr.end();
      child.emit("close", 0);
    });
    return child;
  });
  return files;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const result = new Promise<T>(done => { resolve = done; });
  return { resolve, result };
}

type Message = { content: string | [{ text: string }, { image_url: { url: string } }] };
type RequestRecord = {
  method: string;
  session: string | null;
  body?: { model: string; messages: Message[] };
  signal: AbortSignal;
};
function fixture(t: TestContext, overrides: Partial<ProviderConnection> = {}) {
  const provider: ProviderConnection = {
    id: randomUUID(), kind: "openai", name: "Study", auth: "bearer", images: "auto",
    baseUrl: "https://api.example.test/v1", ...overrides
  };
  const second = { ...provider, id: randomUUID(), name: "Second" };
  const profiles = new Map([provider, second].map(item => [item.id, item]));
  const store = {
    async list() { return [...profiles.values()]; },
    async save(draft: ProviderDraft) {
      const current = profiles.get(draft.id!)!;
      const next = { ...current, name: draft.name };
      profiles.set(next.id, next);
      return next;
    },
    async remove(id: string) { profiles.delete(id); },
    async resolve(id: string) {
      const current = profiles.get(id);
      if (!current) throw new Error("Missing test profile");
      return { provider: current, key: randomUUID() };
    }
  };
  const requests: RequestRecord[] = [];
  const replies: (Response | (() => Promise<Response>))[] = [];
  t.mock.method(globalThis, "fetch", async (_input: string, options: RequestInit) => {
    requests.push({
      method: options.method!, session: new Headers(options.headers).get("x-opencode-session"),
      signal: options.signal!, body: options.body ? JSON.parse(String(options.body)) : undefined
    });
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected request");
    return typeof reply === "function" ? reply() : reply;
  });
  function delayReply() {
    const entered = deferred<void>();
    const reply = deferred<Response>();
    replies.push(() => { entered.resolve(); return reply.result; });
    return { started: entered.result, finish: reply.resolve };
  }
  const settings = { ...DEFAULT_SETTINGS, providerId: provider.id, model };
  return { service: new ProviderService(store), store, provider, second, settings, requests, replies, delayReply };
}

test("unknown modalities require explicit image input and a prohibition always wins", t => {
  const { provider } = fixture(t);
  const forced = { ...provider, images: "image" as const };
  const text: CatalogModel = { model, displayName: model, inputModalities: ["text"], serviceTiers: [], reasoningEfforts: [] };
  const vision = { ...text, inputModalities: ["text", "image"] };
  for (const models of [[], [{ ...text, modalitiesKnown: false }], [{ ...vision, model: "another" }]]) {
    assert.equal(directImageAllowed(provider, model, models), false);
    assert.equal(directImageAllowed(forced, model, models), true);
  }
  assert.equal(directImageAllowed(provider, model, [vision]), true);
  assert.equal(directImageAllowed({ ...provider, images: "text" }, model, [vision]), false);
  assert.equal(directImageAllowed(forced, model, [vision, text]), false);
  assert.equal(directImageAllowed(forced, "gpt-5.3-codex-spark", []), false);
  assert.equal(directImageAllowed(forced, "  " + model + " ", [text]), false);
  assert.equal(directImageAllowed({ ...forced, kind: "gemini" }, " models/" + model + " ", [text]), false);
});

test("manual model IDs work without a catalog and a failure does not poison the cache", async t => {
  const { service, settings, provider, replies, requests } = fixture(t);
  replies.push(new Response(null, { status: 503 }), catalog());
  assert.equal((await service.prepare(settings, signal())).imageAttached, false);
  assert.equal(service.cached(provider.id), undefined);
  assert.equal((await service.prepare(settings, signal())).imageAttached, true);
  assert.equal((await service.prepare(settings, signal())).imageAttached, true);
  assert.equal((await service.prepare({ ...settings, model: "manual" }, signal())).imageAttached, false);
  assert.equal((await service.prepare({ ...settings, textOnly: true }, signal())).imageAttached, false);
  assert.deepEqual(requests.map(call => call.method), ["GET", "GET"]);
});

test("text mode and Spark skip discovery even if the profile allows images", async t => {
  const { service, settings, requests } = fixture(t, { images: "image" });
  assert.equal((await service.prepare({ ...settings, textOnly: true }, signal())).imageAttached, false);
  assert.equal((await service.prepare({ ...settings, model: "gpt-5.3-codex-spark" }, signal())).imageAttached, false);
  assert.equal(requests.length, 0);
});

test("the test sends only a short prompt to the selected model and accepts only OK", async t => {
  const { service, provider, replies, requests } = fixture(t);
  for (const invalid of [" ", "a\nb", "\u007f", "b".repeat(257), null, 2]) assert.throws(() => validateModel(invalid));
  await assert.rejects(service.test(provider.id, "", signal()));
  replies.push(chat(" OK "), chat("Do not display this response"), new Response("Private details", { status: 401 }));
  const result = await service.test(provider.id, " " + model + " ", signal());
  assert.equal(result.connectionStatus, "connected");
  assert.equal(result.modelStatus, model);
  assert.deepEqual(requests[0].body, { model, messages: [{ role: "user", content: "Reply with only OK." }] });
  await assert.rejects(service.test(provider.id, model, signal()), /expected OK response\.$/);
  await assert.rejects(service.test(provider.id, model, signal()), (error: Error) =>
    error.message.includes("401") && !error.message.includes("Private details"));
  assert.deepEqual(requests.map(call => call.method), ["POST", "POST", "POST"]);
});

test("a new catalog replaces a pending request and cache changes affect only its profile", async t => {
  const { service, provider, second, replies, requests, delayReply } = fixture(t);
  const delayed = delayReply();
  const first = service.catalog(provider.id, signal());
  await delayed.started;
  replies.push(catalog("new"), catalog("other"));
  await service.catalog(provider.id, signal());
  assert.equal(requests[0].signal.aborted, true);
  delayed.finish(catalog("late"));
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(service.cached(provider.id)?.[0].model, "new");
  await service.catalog(second.id, signal());
  await service.save({ ...provider, name: "Renamed" });
  assert.equal(service.cached(provider.id), undefined);
  assert.equal(service.cached(second.id)?.[0].model, "other");
  await service.remove(second.id);
  assert.equal(service.cached(second.id), undefined);
  assert.deepEqual(await service.list(), [{ ...provider, name: "Renamed" }]);
});

test("removal while resolving credentials prevents discovery and a request to the old profile", async t => {
  const { service, provider, store, requests } = fixture(t);
  const original = await store.resolve(provider.id);
  const delayed = deferred<typeof original>();
  store.resolve = () => delayed.result;
  const pending = service.catalog(provider.id, signal());
  await service.remove(provider.id);
  delayed.resolve(original);
  await assert.rejects(pending, /connection changed/i);
  assert.equal(requests.length, 0);
});

test("an edit during discovery invalidates both the catalog and the capture route", async t => {
  const { service, settings, provider, delayReply } = fixture(t);
  const delayed = delayReply();
  const pending = service.prepare(settings, signal());
  await delayed.started;
  await service.save({ ...provider, name: "Changed" });
  delayed.finish(catalog());
  await assert.rejects(pending, /connection changed|select the connection again/i);
  assert.equal(service.cached(provider.id), undefined);
});

test("the saved route rejects a different provider, a different model and a deleted profile before OCR", async t => {
  const { service, settings, provider, second, requests } = fixture(t, { images: "text" });
  const files = fakeOcr(t);
  const route = await service.prepare(settings, signal());
  const send = (values: typeof settings) => service.answer(route, image, values, signal(), ocr, () => assert.fail());
  await assert.rejects(send({ ...settings, providerId: second.id }), /connection/i);
  await assert.rejects(send({ ...settings, model: "another" }), /connection changed/i);
  await service.remove(provider.id);
  await assert.rejects(send(settings), /connection changed/i);
  assert.equal(requests.length, 0);
  assert.equal(files.length, 0);
});

test("cancellation during catalog discovery cannot fall back to OCR", async t => {
  const { service, settings, delayReply, requests } = fixture(t);
  const controller = new AbortController();
  const delayed = delayReply();
  const pending = service.prepare(settings, controller.signal);
  await delayed.started;
  controller.abort();
  delayed.finish(catalog());
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(service.test(settings.providerId, model, controller.signal), { name: "AbortError" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(service.cached(settings.providerId), undefined);
});

test("Go keeps one session for the repair and starts a new session for the next answer", async t => {
  const { service, settings, requests, replies } = fixture(t, { kind: "go", baseUrl: "https://opencode.ai/inference/go" });
  const files = fakeOcr(t);
  const run = signal();
  replies.push(catalog(), chat("invalid JSON"), chat(answer), chat(answer));
  const route = await service.prepare(settings, run);
  let started = 0;
  for (let i = 0; i < 2; i++) {
    const result = await service.answer(route, image, settings, run, ocr, () => { started++; });
    assert.equal(result.text, "Four");
  }
  assert.equal(started, 3);
  assert.deepEqual(requests.map(call => call.method), ["GET", "POST", "POST", "POST"]);
  const [, first, repair, next] = requests;
  assert.ok(first.session);
  assert.equal(first.session, repair.session);
  assert.notEqual(first.session, next.session);
  for (const { body } of [first, repair, next]) {
    assert.ok(body);
    assert.equal(body.model, model);
    const content = body.messages[0].content;
    assert.ok(Array.isArray(content));
    if (body === repair.body) assert.match(content[0].text, /"previousAnswer":"invalid JSON"/);
    assert.equal(content[1].image_url.url, "data:image/png;base64," + image.toString("base64"));
  }
  assert.equal(files.length, 2);
  for (const file of files) assert.equal(existsSync(file), false);
});

test("OCR text mode removes the capture before sending and never forwards the image", async t => {
  const { service, settings, replies, requests } = fixture(t, { images: "text" });
  const files = fakeOcr(t);
  const route = await service.prepare(settings, signal());
  let removed = false;
  replies.push(async () => { removed = !existsSync(files[0]); return chat(answer); });
  await service.answer(route, image, settings, signal(), ocr, () => {});
  assert.equal(removed, true);
  assert.equal(requests.length, 1);
  const content = requests[0].body?.messages[0].content;
  assert.ok(typeof content === "string");
  assert.ok(content.includes(question));
  assert.ok(!content.includes(image.toString("base64")));
});

test("a refreshed catalog can block an image after the route is prepared", async t => {
  const { service, settings, replies, requests } = fixture(t, { images: "image" });
  fakeOcr(t);
  replies.push(catalog(), Response.json({ data: [{ id: model, input_modalities: ["text"] }] }), chat(answer));
  const route = await service.prepare(settings, signal());
  assert.equal(route.imageAttached, true);
  await service.catalog(settings.providerId, signal());
  await service.answer(route, image, settings, signal(), ocr, () => {});
  assert.equal(typeof requests[2].body?.messages[0].content, "string");
});

test("without readable OCR a text request stops before the network", async t => {
  const { service, settings, requests } = fixture(t, { images: "text" });
  const files = fakeOcr(t, false);
  const route = await service.prepare(settings, signal());
  await assert.rejects(service.answer(route, image, settings, signal(), ocr, () => assert.fail()), /needs readable local OCR/);
  assert.equal(requests.length, 0);
  assert.equal(files.length, 1);
  assert.equal(existsSync(files[0]), false);
});

test("cancelling the first answer prevents a repair and removes the capture", async t => {
  const { service, settings, requests, delayReply } = fixture(t, { images: "text" });
  const files = fakeOcr(t);
  const controller = new AbortController();
  const route = await service.prepare(settings, controller.signal);
  const delayed = delayReply();
  const pending = service.answer(route, image, settings, controller.signal, ocr, () => {});
  await delayed.started;
  controller.abort();
  delayed.finish(chat("incomplete"));
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(existsSync(files[0]), false);
});

test("a profile edit while waiting for the answer blocks a repair with the old credentials", async t => {
  const { service, settings, provider, requests, delayReply } = fixture(t, { images: "text" });
  fakeOcr(t);
  const route = await service.prepare(settings, signal());
  const delayed = delayReply();
  const pending = service.answer(route, image, settings, signal(), ocr, () => {});
  await delayed.started;
  await service.save({ ...provider, name: "Modified" });
  delayed.finish(chat("incomplete"));
  await assert.rejects(pending, /connection changed/i);
  assert.equal(requests.length, 1);
});

test("a repair shares the first attempt's deadline and a late answer is rejected", async t => {
  const { service, settings, requests, replies } = fixture(t, { images: "text" });
  fakeOcr(t);
  const route = await service.prepare(settings, signal());
  const deadline = new AbortController();
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => { limits.push(ms); return deadline.signal; });
  replies.push(chat("incomplete"), async () => { deadline.abort(); return chat(answer); });
  await assert.rejects(service.answer(route, image, settings, signal(), ocr, () => {}), /did not respond in time/);
  assert.equal(requests.length, 2);
  assert.deepEqual(limits, [settings.timeoutSeconds * 1000]);
});

test("an image prohibition during the first request also blocks the repair", async t => {
  const { service, settings, replies, requests } = fixture(t);
  fakeOcr(t);
  replies.push(catalog(), async () => {
    await service.catalog(settings.providerId, signal());
    return chat("invalid JSON");
  }, Response.json({ data: [{ id: model, type: "chat", input_modalities: ["text"] }] }));
  const route = await service.prepare(settings, signal());
  assert.equal(route.imageAttached, true);
  await assert.rejects(service.answer(route, image, settings, signal(), ocr, () => {}), /Image input changed/);
  assert.deepEqual(requests.map(call => call.method), ["GET", "POST", "GET"]);
});

test("Gemini aliases use the catalog ID and manual IDs must match their protocol", () => {
  assert.equal(validateModel(" models/example ", "gemini"), "example");
  assert.equal(validateModel("vendor/example", "openai"), "vendor/example");
  for (const id of ["./example", "models/../example", "has spaces", "bad?url"]) {
    assert.throws(() => validateModel(id, "gemini"));
  }
});

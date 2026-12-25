import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test, { type TestContext } from "node:test";
import { listProviderModels, requestProvider } from "../src/provider-http";
import type { ProviderConnection, ProviderKind } from "../src/provider-types";

const key = "synthetic-provider-value";
const prompt = "Synthetic question";
const image = Buffer.from([0, 1, 200, 255]);
const encoded = image.toString("base64");
const imageUrl = `data:image/png;base64,${encoded}`;
const go = "https://opencode.ai/inference/go";
const signal = () => new AbortController().signal;

function connection(kind: ProviderKind, values: Partial<ProviderConnection> = {}): ProviderConnection {
  return {
    id: "fixture", name: "Synthetic", kind, images: "auto",
    baseUrl: kind === "go" ? go : kind === "gemini" ? "https://api.example.test/v1beta" : "https://api.example.test/v1",
    auth: kind === "anthropic" ? "x-api-key" : kind === "gemini" ? "x-goog-api-key" : "bearer",
    ...values
  };
}

function responses(t: TestContext, ...queue: unknown[]) {
  const calls: { url: string; options: RequestInit; headers: Headers; body: any }[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, options: RequestInit) => {
    calls.push({
      url: String(input), options, headers: new Headers(options.headers),
      body: options.body ? JSON.parse(String(options.body)) : undefined
    });
    if (!queue.length) throw new Error("Unexpected request");
    const result = queue.shift();
    if (result instanceof Error) throw result;
    return result instanceof Response ? result : Response.json(result);
  });
  return calls;
}

const chat = {
  model: "test-2026-01-01",
  choices: [{ finish_reason: "stop", message: { role: "assistant", content: " OK ", reasoning_content: "private" } }]
};

test("Go lists public and workspace chat models on the fixed origin and checks PNG support", async (t) => {
  const catalog = { data: [
    { id: "one", type: "chat", name: "First", modalities: { input: ["text", "image/png"], output: ["text"] }, recommended_api: "responses" },
    { id: "two", type: "chat", name: "Second", modalities: { input: ["text", "image/jpeg"] } },
    { id: "three", type: "decision", modalities: { input: ["text", "image/png"] } },
    { id: "four", type: "embedding" }
  ] };
  const calls = responses(t, catalog, catalog);
  const provider = connection("go");
  const models = await listProviderModels(provider, "", signal());
  assert.deepEqual(models.map((entry) => [entry.model, entry.displayName, entry.inputModalities, entry.modalitiesKnown]), [
    ["one", "First", ["text", "image"], true], ["two", "Second", ["text"], true]
  ]);
  assert.deepEqual(await listProviderModels(provider, key, signal()), models);
  assert.equal(calls[0].url, go + "/v1/models");
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].headers.has("authorization"), false);
  assert.equal(calls[1].headers.get("authorization"), "Bearer " + key);
  const invalid = connection("go", { baseUrl: "https://other.example.test/inference/go" });
  await assert.rejects(listProviderModels(invalid, key, signal()), /Go base URL/);
  await assert.rejects(requestProvider(invalid, key, "test", prompt, image, signal()), /Go base URL/);
  await assert.rejects(requestProvider(provider, "", "test", prompt, image, signal()), /valid API key/);
  assert.equal(calls.length, 2);
});

test("Go uses one session for the question and its repair and a new session for the next question", async (t) => {
  const calls = responses(t, chat, chat, chat);
  const provider = connection("go");
  const first = signal();
  for (const runSignal of [first, first, signal()]) {
    assert.equal(await requestProvider(provider, key, "test", prompt, image, runSignal), "OK");
  }
  const sessions = calls.map((item) => item.headers.get("x-opencode-session"));
  assert.ok(sessions[0]);
  assert.equal(sessions[0], sessions[1]);
  assert.notEqual(sessions[0], sessions[2]);
  assert.match(calls[0].headers.get("user-agent")!, /^CheatyKitty\//);
  assert.equal(calls[0].url, go + "/openai/v1/chat/completions");
  assert.equal(calls[0].body.model, "test");
  assert.equal(calls[0].body.messages[0].content[1].image_url.url, imageUrl);
});

test("Chat Completions sends the exact ID and one authentication header to a compatible endpoint", async (t) => {
  const calls = responses(t, chat, chat, chat);
  const provider = connection("openai", { auth: "api-key" });
  const result = await requestProvider(provider, key, "org/model:latest", prompt, undefined, signal());
  assert.equal(result, "OK");
  const first = calls[0];
  assert.equal(first.url, provider.baseUrl + "/chat/completions");
  assert.equal(first.options.method, "POST");
  assert.equal(first.options.redirect, "error");
  assert.equal(first.options.credentials, "omit");
  assert.equal(first.headers.get("api-key"), key);
  assert.equal(first.headers.has("authorization"), false);
  assert.deepEqual(first.body, { model: "org/model:latest", messages: [{ role: "user", content: prompt }] });
  await requestProvider(connection("openai"), key, "test", prompt, image, signal());
  assert.deepEqual(calls[1].body.messages[0].content, [
    { type: "text", text: prompt }, { type: "image_url", image_url: { url: imageUrl } }
  ]);
  await requestProvider(connection("openai", { baseUrl: "http://127.0.0.1:8000/v1", auth: "none" }), "", "test", prompt, undefined, signal());
  assert.equal(calls[2].headers.has("authorization"), false);
});

test("Responses requests disable storage and extract only the assistant text", async (t) => {
  const calls = responses(t, {
    status: "completed", output: [
      { type: "reasoning", summary: [{ text: "private" }] },
      { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "OK" }] }
    ]
  });
  const provider = connection("responses");
  assert.equal(await requestProvider(provider, key, "test", prompt, image, signal()), "OK");
  assert.equal(calls[0].url, provider.baseUrl + "/responses");
  assert.equal(calls[0].body.store, false);
  assert.deepEqual(calls[0].body.input[0].content, [
    { type: "input_text", text: prompt }, { type: "input_image", image_url: imageUrl, detail: "auto" }
  ]);
});

test("open HTTPS and loopback HTTP connections send no authentication headers", async (t) => {
  const allowed = ["https://open.example.test/v1", "http://localhost:8111/v1", "http://127.0.0.2/v1", "http://[::1]:8000/v1"];
  const calls = responses(t, ...allowed.flatMap(() => [{ data: [{ id: "test" }] }, chat]));
  for (const baseUrl of allowed) {
    const provider = connection("openai", { baseUrl, auth: "none" });
    await listProviderModels(provider, "", signal());
    await requestProvider(provider, "", "test", prompt, undefined, signal());
    await assert.rejects(listProviderModels(provider, key, signal()), /Remove the API key/);
  }
  for (const baseUrl of ["http://open.example.test/v1", "http://localhost.example.test/v1", "http://192.168.10.1/v1"]) {
    await assert.rejects(listProviderModels(connection("openai", { baseUrl, auth: "none" }), "", signal()), /base URL/);
  }
  assert.equal(calls.length, 2 * allowed.length);
  for (const { headers } of calls) {
    for (const name of ["authorization", "x-api-key", "x-goog-api-key", "api-key"]) assert.equal(headers.has(name), false);
  }
});

test("Anthropic follows after_id and reads only text blocks from Messages", async (t) => {
  const calls = responses(t,
    { data: [{ id: "one", type: "model", capabilities: { image_input: { supported: true } } }], has_more: true, last_id: "one" },
    { data: [{ id: "two", display_name: "Second", capabilities: { image_input: { supported: false } } }], has_more: false },
    { model: "one-20260101", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "OK" }] }
  );
  const provider = connection("anthropic");
  const models = await listProviderModels(provider, key, signal());
  assert.deepEqual(models.map((entry) => entry.inputModalities), [["text", "image"], ["text"]]);
  assert.equal(models[1].displayName, "Second");
  assert.equal(calls[1].url, provider.baseUrl + "/models?after_id=one");
  assert.equal(await requestProvider(provider, key, "one", prompt, image, signal()), "OK");
  assert.equal(calls[2].url, provider.baseUrl + "/messages");
  assert.equal(calls[2].headers.get("x-api-key"), key);
  assert.equal(calls[2].headers.get("anthropic-version"), "2023-06-01");
  assert.ok(calls[2].body.max_tokens > 0);
  assert.deepEqual(calls[2].body.messages[0].content[0], { type: "image", source: { type: "base64", media_type: "image/png", data: encoded } });
});

test("the Claude API uses the current version and omits the removed options", async (t) => {
  const calls = responses(t, { data: [] }, { stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
  const provider = connection("anthropic", { baseUrl: "https://api.anthropic.com/v1" });
  await listProviderModels(provider, key, signal());
  await requestProvider(provider, key, "test", prompt, undefined, signal());
  for (const { headers } of calls) assert.equal(headers.get("anthropic-version"), "2026-10-21");
  assert.deepEqual(Object.keys(calls[1].body).sort(), ["max_tokens", "messages", "model"]);
});

test("Gemini follows pageToken and sends PNG bytes to generateContent without a key in the URL", async (t) => {
  const calls = responses(t,
    { models: [{ name: "models/example", displayName: "Example", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "a+b/c==" },
    { models: [{ name: "models/other", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] }] },
    { modelVersion: "example-001", candidates: [{ finishReason: "STOP", content: { parts: [{ thought: true, text: "private" }, { text: "OK" }] } }] }
  );
  const provider = connection("gemini");
  const models = await listProviderModels(provider, key, signal());
  assert.deepEqual(models.map((entry) => entry.model), ["example"]);
  assert.equal(models[0].modalitiesKnown, false);
  assert.equal(new URL(calls[1].url).searchParams.get("pageToken"), "a+b/c==");
  assert.equal(await requestProvider(provider, key, "models/example", prompt, image, signal()), "OK");
  assert.equal(calls[2].url, provider.baseUrl + "/models/example:generateContent");
  for (const call of calls) {
    assert.equal(call.headers.get("x-goog-api-key"), key);
    assert.ok(!call.url.includes(key));
  }
  assert.deepEqual(calls[2].body.contents[0].parts, [{ inlineData: { mimeType: "image/png", data: encoded } }, { text: prompt }]);
  await assert.rejects(requestProvider(provider, key, "../other", prompt, image, signal()), /model ID/);
  assert.equal(calls.length, 3);
});

test("compatible catalogs exclude non-chat entries and use text for unknown or conflicting input types", async (t) => {
  responses(t, { data: [
    { id: "custom" }, { id: "text-embedding-3-small" }, { id: "tts-1" }, { id: "gpt-image-1" },
    { id: "audio", type: "speech" }, { id: "picture", output_modalities: ["image"] },
    { id: "vision", architecture: { input_modalities: ["text", "image"] } },
    { id: "conflict", input_modalities: ["text"] }, { id: "conflict", input_modalities: ["text", "image"] }, { id: "conflict" },
    { id: "mixed", input_modalities: ["image", "text"], capabilities: { image_input: { supported: false } } },
    { id: key }, { id: "hidden", name: "Reflected " + key }, null
  ] });
  const models = await listProviderModels(connection("openai"), key, signal());
  assert.deepEqual(models.map((entry) => [entry.model, entry.modalitiesKnown, entry.inputModalities]), [
    ["custom", false, ["text"]], ["vision", true, ["text", "image"]], ["conflict", true, ["text"]],
    ["mixed", true, ["text"]], ["hidden", false, ["text"]]
  ]);
  assert.ok(!JSON.stringify(models).includes(key));
});

test("catalog pagination rejects loops, extra pages and a reflected credential", async (t) => {
  const page = (nextPageToken: string) => ({ models: [], nextPageToken });
  const calls = responses(t, page("repeat"), page("repeat"), page(key), ...Array.from({ length: 10 }, (_, n) => page(String(n))));
  const provider = connection("gemini");
  await assert.rejects(listProviderModels(provider, key, signal()), /cursor/);
  await assert.rejects(listProviderModels(provider, key, signal()), /cursor/);
  await assert.rejects(listProviderModels(provider, key, signal()), /page limit/);
  assert.equal(calls.length, 13);
  assert.ok(calls.every(({ url }) => !url.includes(key)));
});

test("the model count limit applies across all pages before filtering", async (t) => {
  const calls = responses(t,
    { data: Array(5000).fill({ type: "embedding" }), has_more: true, last_id: "id" },
    { data: [{ id: "extra" }] }
  );
  await assert.rejects(listProviderModels(connection("anthropic"), key, signal()), /too many models/);
  assert.equal(calls.length, 2);
});

test("the client rejects incomplete responses, tool output, refusals and empty text", async (t) => {
  const cases: [ProviderKind, unknown][] = [
    ["openai", { choices: [{ finish_reason: "length", message: { content: "OK" } }] }],
    ["openai", { choices: [{ message: { content: "OK", refusal: "blocked" } }] }],
    ["openai", { choices: [{ message: { content: "OK", function_call: {} } }] }],
    ["responses", { status: "incomplete", output_text: "OK" }],
    ["responses", { output: [{ type: "function_call" }, { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }] }],
    ["anthropic", { stop_reason: "tool_use", content: [{ type: "text", text: "OK" }] }],
    ["anthropic", { stop_reason: "end_turn", role: "user", content: [{ type: "text", text: "OK" }] }],
    ["gemini", { candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "OK" }] } }] }],
    ["gemini", { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "OK" }, { functionCall: {} }] } }] }],
    ["go", { choices: [{ message: { content: "  " } }] }]
  ];
  responses(t, ...cases.map(([, value]) => value));
  for (const [kind] of cases) await assert.rejects(requestProvider(connection(kind), key, "test", prompt, undefined, signal()), /answer/);
});

test("the client reads UTF-8 across chunks and rejects invalid text", async (t) => {
  const value = "Текст 🌙";
  const data = Buffer.from(JSON.stringify({ choices: [{ message: { content: value } }] }));
  const split = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < data.length; i++) controller.enqueue(data.subarray(i, i + 1));
      controller.close();
    }
  });
  const malformed = Buffer.from(data);
  malformed[malformed.indexOf(value)] = 0xff;
  responses(t, new Response(split), new Response(malformed));
  assert.equal(await requestProvider(connection("openai"), key, "test", prompt, undefined, signal()), value);
  await assert.rejects(requestProvider(connection("openai"), key, "test", prompt, undefined, signal()), /valid JSON/);
});

test("provider diagnostics never copy transport errors, returned keys or response bodies", async (t) => {
  const privateData = key + " " + prompt;
  const calls = responses(t,
    new Error(privateData), new Response(privateData, { status: 401 }),
    new Response(privateData, { status: 302, headers: { Location: "https://other.example.test/" } }),
    new Response(privateData), { error: { message: privateData } }, { choices: [{ message: { content: privateData } }] }
  );
  for (let i = 0; i < 6; i++) {
    await assert.rejects(requestProvider(connection("openai"), key, "test", prompt, undefined, signal()), (error: Error) => {
      assert.ok(!error.message.includes(key) && !error.message.includes(prompt));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.equal(calls.length, 6);
  assert.ok(calls.every(({ options }) => options.redirect === "error"));
});

test("oversized requests and insecure origins fail before fetch", async (t) => {
  const calls = responses(t);
  const provider = connection("openai");
  for (const baseUrl of ["http://api.example.test/v1", "https://user@example.test/v1", "https://api.example.test/v1?q=1"]) {
    await assert.rejects(listProviderModels({ ...provider, baseUrl }, key, signal()), /base URL/);
  }
  await assert.rejects(requestProvider(provider, key, "test", prompt, Buffer.alloc(20 * 1024 * 1024 + 1), signal()), /smaller/);
  await assert.rejects(requestProvider(provider, key, "test", "x".repeat(262145), undefined, signal()), /size/);
  await assert.rejects(requestProvider({ ...provider, images: "text" }, key, "test", prompt, image, signal()), /off/);
  await assert.rejects(requestProvider(provider, key, "test", prompt, undefined, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(calls.length, 0);
});

test("the response size limit applies before and during the read", async (t) => {
  responses(t, new Response("{}", { headers: { "content-length": "5000000" } }), new Response(new Uint8Array(2 * 1024 * 1024 + 1)));
  await assert.rejects(listProviderModels(connection("openai"), key, signal()), /size limit/);
  await assert.rejects(requestProvider(connection("openai"), key, "test", prompt, undefined, signal()), /size limit/);
});

test("cancellation during the response read closes the stream and removes listeners", async (t) => {
  const controller = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull() { controller.abort(); },
    cancel() { cancelled = true; }
  }, { highWaterMark: 0 });
  const calls = responses(t, new Response(stream));
  await assert.rejects(listProviderModels(connection("openai"), key, controller.signal), { name: "AbortError" });
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(cancelled, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

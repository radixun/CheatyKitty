import { randomUUID } from "node:crypto";
import type { CatalogModel } from "./model-catalog";
import { resemblesApiKey, type ProviderConnection, type ProviderKind } from "./provider-types";

const { version } = require("../package.json") as { version: string };
const GO_BASE = "https://opencode.ai/inference/go";
const MIB = 1024 * 1024;
const MAX_PAGES = 10;
const MAX_MODELS = 5000;
const goSessions = new WeakMap<AbortSignal, string>();
type Json = Record<string, unknown>;

function object(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function hasKey(text: string, key: string): boolean {
  return !!key && (text === key || (key.length >= 8 && text.includes(key)));
}

function endpoint(provider: ProviderConnection, path: string): URL {
  // A Go key must never follow an address in a profile or a model catalog.
  if (provider.kind === "go" && provider.baseUrl !== GO_BASE) throw new Error("Use the OpenCode Go base URL.");
  let url: URL;
  try { url = new URL(provider.baseUrl + path); }
  catch { throw new Error("Check the API base URL."); }
  const local = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new Error("Check the API base URL and authentication settings.");
  }
  return url;
}

function requestHeaders(provider: ProviderConnection, key: string, signal: AbortSignal, post: boolean): Headers {
  const headers = new Headers({ Accept: "application/json", "User-Agent": `CheatyKitty/${version}` });
  if (post) headers.set("Content-Type", "application/json");
  if (provider.kind === "anthropic") {
    headers.set("anthropic-version", new URL(provider.baseUrl).hostname === "api.anthropic.com" ? "2026-10-21" : "2023-06-01");
  }
  if (provider.kind === "go") {
    const session = goSessions.get(signal) ?? `ses_${randomUUID()}`;
    goSessions.set(signal, session);
    headers.set("x-opencode-session", session);
    if (!post && !key) return headers;
  }
  const auth = provider.kind === "go" ? "bearer" : provider.auth;
  if (auth === "none") {
    if (key) throw new Error("Remove the API key to use no authentication.");
    return headers;
  }
  if (!/^[!-~]{1,8192}$/.test(key)) throw new Error("Enter a valid API key.");
  if (auth === "bearer") headers.set("Authorization", `Bearer ${key}`);
  else if (auth === "x-api-key" || auth === "x-goog-api-key" || auth === "api-key") headers.set(auth, key);
  else throw new Error("Select a supported authentication method.");
  return headers;
}

function statusError(status: number): Error {
  const hint = status === 401 || status === 403 ? "Check the API key and model access."
    : status === 429 ? "Check the usage limit and try again later."
    : status === 404 ? "Check the API base URL and model ID."
    : status >= 300 && status < 400 ? "Redirects are disabled. Use the final base URL."
    : status >= 500 ? "Try again later." : "Check the model and input settings.";
  return new Error(`The provider returned HTTP ${status}. ${hint}`);
}

async function readJson(response: Response, limit: number, signal: AbortSignal): Promise<Json> {
  const oversized = new Error("The provider response exceeds the size limit.");
  if (!response.ok || response.redirected || Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => undefined);
    if (!response.ok || response.redirected) throw statusError(response.redirected ? 302 : response.status);
    throw oversized;
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The provider returned an empty response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { cancel(); throw oversized; }
      chunks.push(value);
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const data = object(JSON.parse(raw));
    if (data.error || !Object.keys(data).length) throw new Error();
    return data;
  } catch (error) {
    signal.throwIfAborted();
    if (error === oversized) throw error;
    throw new Error("The provider did not return a valid JSON response.");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function send(provider: ProviderConnection, url: URL, key: string, signal: AbortSignal, body?: Json): Promise<Json> {
  signal.throwIfAborted();
  const headers = requestHeaders(provider, key, signal, !!body);
  const payload = body && JSON.stringify(body);
  if (hasKey(url.href, key) || (payload && hasKey(payload, key))) throw new Error("Remove the API key from the URL or request data.");
  let response: Response;
  try {
    response = await fetch(url.href, {
      method: body ? "POST" : "GET", headers, signal, body: payload,
      redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer"
    });
  } catch {
    signal.throwIfAborted();
    throw new Error("Cannot reach the provider. Check the connection and the final API base URL.");
  }
  if (signal.aborted) {
    void response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
  }
  return readJson(response, body ? 2 * MIB : 4 * MIB, signal);
}

export function modelId(value: unknown, kind: ProviderKind): string {
  if (typeof value !== "string" || resemblesApiKey(value)) return "";
  const id = kind === "gemini" ? value.replace(/^models\//, "") : value;
  if (kind === "gemini" && !/^[a-z0-9][a-z0-9_.-]*$/i.test(id)) return "";
  return /^[^\s\p{C}?#\\]{1,256}$/u.test(id) ? id : "";
}

function catalogEntry(raw: unknown, kind: ProviderKind, key: string): CatalogModel | null {
  const entry = object(raw);
  const model = modelId(kind === "gemini" ? entry.name : entry.id, kind);
  if (!model || (key && model.includes(key))) return null;
  if (kind === "go" && entry.type !== "chat") return null;
  if (kind === "gemini" && !list(entry.supportedGenerationMethods).includes("generateContent")) return null;
  if (entry.type !== undefined && (typeof entry.type !== "string" ||
      !["chat", "model", "llm", "text", "language", "text-generation", "completion"].includes(entry.type))) return null;
  if (/(?:^|[\/_:.-])(?:embeddings?|embed|moderation|rerank|transcribe|transcription|whisper|tts|realtime|audio|speech|sora|imagen|veo|dall-e|gpt-image|image-generation|decision)(?:$|[\/_:.-])/i.test(model)) return null;
  if (kind === "gemini" && /(?:^|-)(?:image|nano-banana)(?:-|$)/i.test(model)) return null;
  const modalities = object(entry.modalities);
  const architecture = object(entry.architecture);
  const output = list(modalities.output ?? entry.output_modalities ?? architecture.output_modalities);
  if (output.length && !output.includes("text") && !output.includes("text/plain")) return null;
  const input = list(modalities.input ?? entry.input_modalities ?? entry.inputModalities ?? architecture.input_modalities);
  const imageSupport = object(object(entry.capabilities).image_input).supported;
  const acceptsPng = input.length ? imageSupport !== false &&
    input.some((item) => item === "image" || item === "image/png" || item === "image/*") : imageSupport === true;
  const label = entry.displayName ?? entry.display_name ?? entry.name;
  const displayName = typeof label === "string" && label.length <= 160 && label.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(label) && !(key && label.includes(key)) ? label.trim() : model;
  return {
    model, displayName, inputModalities: acceptsPng ? ["text", "image"] : ["text"],
    modalitiesKnown: input.length > 0 || typeof imageSupport === "boolean",
    reasoningEfforts: [], serviceTiers: []
  };
}

export async function listProviderModels(provider: ProviderConnection, key: string, signal: AbortSignal): Promise<CatalogModel[]> {
  const { kind } = provider;
  const url = endpoint(provider, kind === "go" ? "/v1/models" : "/models");
  const models = new Map<string, CatalogModel>();
  const seen = new Set<string>();
  let count = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await send(provider, url, key, signal);
    signal.throwIfAborted();
    const entries = kind === "gemini" ? data.models : data.data;
    if (!Array.isArray(entries)) throw new Error("The provider returned an invalid model list.");
    count += entries.length;
    if (count > MAX_MODELS) throw new Error("The provider returned too many models.");
    for (const raw of entries) {
      const entry = catalogEntry(raw, kind, key);
      if (!entry) continue;
      const previous = models.get(entry.model);
      if (!previous || (!entry.inputModalities.includes("image") &&
          (entry.modalitiesKnown || previous.inputModalities.includes("image")))) models.set(entry.model, entry);
    }
    // A provider can supply a cursor, never a new destination.
    const cursor = kind === "gemini" ? data.nextPageToken : data.has_more ? data.last_id : data.next_cursor;
    if (!cursor && !data.has_more) return [...models.values()];
    if (typeof cursor !== "string" || !cursor || cursor.length > 1024 || seen.has(cursor) || (key && cursor.includes(key))) {
      throw new Error("The provider returned an invalid model list cursor.");
    }
    seen.add(cursor);
    url.searchParams.set(kind === "gemini" ? "pageToken" : kind === "anthropic" ? "after_id" : data.has_more ? "after" : "cursor", cursor);
  }
  throw new Error("The model list exceeds the page limit.");
}

function requestBody(kind: ProviderKind, model: string, prompt: string, image?: Buffer): Json {
  const data = image?.toString("base64");
  if (kind === "anthropic") {
    const content = [
      ...(data ? [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] : []),
      { type: "text", text: prompt }
    ];
    return { model, max_tokens: 4096, messages: [{ role: "user", content }] };
  }
  if (kind === "gemini") {
    const parts = [...(data ? [{ inlineData: { mimeType: "image/png", data } }] : []), { text: prompt }];
    return { contents: [{ role: "user", parts }] };
  }
  const imageUrl = `data:image/png;base64,${data}`;
  if (kind === "responses") {
    const content = [{ type: "input_text", text: prompt }, ...(data ? [{ type: "input_image", image_url: imageUrl, detail: "auto" }] : [])];
    return { model, store: false, input: [{ role: "user", content }] };
  }
  const content = data ? [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: imageUrl } }] : prompt;
  return { model, messages: [{ role: "user", content }] };
}

function answerText(kind: ProviderKind, data: Json): string {
  const invalid = new Error("The provider did not return a complete text answer.");
  const blocks = (value: unknown, type: string) => list(value).map(object).map((part) => {
    if (part.type === "refusal" || part.type === "tool_use") throw invalid;
    return part.type === type && typeof part.text === "string" ? part.text : "";
  }).join("");
  if (kind === "responses") {
    if (data.status !== undefined && data.status !== "completed") throw invalid;
    if (!data.output && typeof data.output_text === "string") return data.output_text;
    const output = list(data.output).map(object);
    if (output.some((part) => part.type === "function_call" || part.type === "custom_tool_call")) throw invalid;
    const messages = output.filter((part) => part.type === "message" && part.role === "assistant");
    return messages.map((message) => {
      if (message.status !== undefined && message.status !== "completed") throw invalid;
      return blocks(message.content, "output_text");
    }).join("\n");
  }
  if (kind === "anthropic") {
    if ((data.role !== undefined && data.role !== "assistant") ||
        (data.stop_reason !== "end_turn" && data.stop_reason !== "stop_sequence")) throw invalid;
    return blocks(data.content, "text");
  }
  if (kind === "gemini") {
    const candidate = object(list(data.candidates)[0]);
    if (object(data.promptFeedback).blockReason || candidate.finishReason !== "STOP") throw invalid;
    const content = object(candidate.content);
    if (content.role !== undefined && content.role !== "model") throw invalid;
    return list(content.parts).map(object).map((part) => {
      if (part.functionCall) throw invalid;
      return !part.thought && typeof part.text === "string" ? part.text : "";
    }).join("");
  }
  const choice = object(list(data.choices)[0]);
  const message = object(choice.message);
  if ((choice.finish_reason !== undefined && choice.finish_reason !== "stop") || message.refusal ||
      (message.role !== undefined && message.role !== "assistant") || message.function_call || list(message.tool_calls).length) throw invalid;
  return typeof message.content === "string" ? message.content : blocks(message.content, "text");
}

export async function requestProvider(provider: ProviderConnection, key: string, model: string, prompt: string, image: Buffer | undefined, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const { kind } = provider;
  const id = modelId(model, kind);
  if (!id || hasKey(id, key)) throw new Error("Enter a valid model ID.");
  if (!prompt.trim() || Buffer.byteLength(prompt) > 256 * 1024 || hasKey(prompt, key)) throw new Error("Check the question text and its size.");
  if (image && provider.images === "text") throw new Error("Image input is off for this connection.");
  if (image && (!image.length || image.length > 20 * MIB)) throw new Error("Select a smaller capture area.");
  const path = {
    go: "/openai/v1/chat/completions", openai: "/chat/completions", responses: "/responses", anthropic: "/messages",
    gemini: `/models/${id}:generateContent`
  }[kind];
  const url = endpoint(provider, path);
  const data = await send(provider, url, key, signal, requestBody(kind, id, prompt, image));
  signal.throwIfAborted();
  // Providers can resolve an alias to a dated model ID. Never retry with a different model.
  const text = answerText(kind, data).trim();
  if (!text || (key && text.includes(key)) || Buffer.byteLength(text) > 128 * 1024) throw new Error("The provider returned an invalid text answer.");
  return text;
}

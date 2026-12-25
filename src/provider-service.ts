import { resemblesApiKey, type ProviderConnection, type ProviderDraft, type ProviderKind } from "./provider-types";
import type { ProviderStore } from "./provider-store";
import type { CatalogModel } from "./model-catalog";
import { allowsImageAttachment, promptForContext, runAnswerFlow } from "./codex";
import { listProviderModels, modelId, requestProvider } from "./provider-http";
import type { CodexTestResult, Settings } from "./types";

type Connection = { provider: ProviderConnection; key: string };
type Route = Connection & { imageAttached: boolean; model: string; revision: number | undefined };
type Transport = { list: typeof listProviderModels; send: typeof requestProvider };
type Storage = Pick<ProviderStore, "list" | "save" | "remove" | "resolve">;

// Explicit prohibitions always win. An unknown direct model defaults to OCR.
export function directImageAllowed(provider: ProviderConnection, model: string, models: CatalogModel[]): boolean {
  model = model.trim();
  if (provider.kind === "gemini") model = model.replace(/^models\//, "");
  if (provider.images === "text" || !allowsImageAttachment(model)) return false;
  const matches = models.filter(item => item.model === model && item.modalitiesKnown !== false);
  if (!matches.length) return provider.images === "image";
  return matches.every(item => item.inputModalities.includes("image"));
}

export function validateModel(value: unknown, kind?: ProviderKind): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("Enter a model ID of up to 256 characters.");
  }
  if (resemblesApiKey(value)) throw new Error("Do not enter an API key in the model field.");
  if (!kind) return value.trim();
  const id = modelId(value.trim(), kind);
  if (!id) throw new Error("Enter a valid model ID for this connection.");
  return id;
}

const outputFormat = 'Use exactly these five JSON fields. Example format only. {"question_text":"...","option_label":"","option_number":"","answer_text":"...","confidence":0.8} Use strings except for confidence, a number from 0 to 1. Do not include markdown.';

async function bounded<T>(signal: AbortSignal, ms: number, task: (s: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  const local = AbortSignal.any([signal, deadline]);
  try {
    local.throwIfAborted();
    const result = await task(local);
    local.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new Error("The provider did not respond in time.");
    throw error;
  }
}

export class ProviderService {
  private readonly models = new Map<string, CatalogModel[]>();
  private readonly pending = new Map<string, AbortController>();
  private readonly revision = new Map<string, number>();
  constructor(
    private readonly store: Storage,
    private readonly transport: Transport = { list: listProviderModels, send: requestProvider }
  ) {}

  list() { return this.store.list(); }
  cached(id: string) { return this.models.get(id); }

  private invalidate(id: string) {
    this.pending.get(id)?.abort();
    this.pending.delete(id);
    this.models.delete(id);
    this.revision.set(id, (this.revision.get(id) ?? 0) + 1);
  }

  async save(draft: ProviderDraft) {
    const saved = await this.store.save(draft);
    this.invalidate(saved.id);
    return saved;
  }

  async remove(id: string) {
    await this.store.remove(id);
    this.invalidate(id);
  }

  private async connection(id: string, signal: AbortSignal) {
    const revision = this.revision.get(id);
    signal.throwIfAborted();
    const result = await this.store.resolve(id);
    signal.throwIfAborted();
    if (revision !== this.revision.get(id) || result.provider.id !== id) {
      throw new Error("The connection changed. Select it again.");
    }
    return result;
  }

  private async discover({ provider, key }: Connection, signal: AbortSignal) {
    const id = provider.id;
    this.pending.get(id)?.abort();
    const controller = new AbortController();
    this.pending.set(id, controller);
    const local = AbortSignal.any([signal, controller.signal]);
    try {
      const models = await bounded(local, 15000, s => this.transport.list(provider, key, s));
      local.throwIfAborted();
      this.models.set(id, models);
      return models;
    } finally {
      if (this.pending.get(id) === controller) this.pending.delete(id);
    }
  }

  async catalog(id: string, signal: AbortSignal) {
    return this.discover(await this.connection(id, signal), signal);
  }

  async test(id: string, model: string, signal: AbortSignal): Promise<CodexTestResult> {
    const { provider, key } = await this.connection(id, signal);
    const value = validateModel(model, provider.kind);
    const text = await bounded(signal, 60000, s =>
      this.transport.send(provider, key, value, "Reply with only OK.", undefined, s));
    if (text.trim() !== "OK") throw new Error("The model did not return the expected OK response.");
    return { connectionStatus: "connected", modelStatus: value, message: `${provider.name} · ${value} returned OK.` };
  }

  async prepare(settings: Settings, signal: AbortSignal): Promise<Route> {
    const revision = this.revision.get(settings.providerId);
    const connection = await this.connection(settings.providerId, signal);
    const provider = connection.provider;
    const model = validateModel(settings.model, provider.kind);
    let catalog = this.cached(provider.id);
    if (!catalog && !settings.textOnly && provider.images !== "text" && allowsImageAttachment(model)) {
      try { catalog = await this.discover(connection, signal); }
      catch { signal.throwIfAborted(); } // Manual IDs also work without a catalog.
    }
    signal.throwIfAborted();
    if (revision !== this.revision.get(provider.id)) throw new Error("The connection changed. Select it again.");
    return { ...connection, model, revision, imageAttached: !settings.textOnly && directImageAllowed(provider, model, catalog ?? []) };
  }

  async answer(route: Route, png: Buffer, settings: Settings, signal: AbortSignal, ocrExecutable: string, started: () => void) {
    if (route.provider.id !== settings.providerId) throw new Error("Select the connection again.");
    const model = validateModel(settings.model, route.provider.kind);
    const { provider, key } = route;
    const checkRoute = () => {
      if (route.model !== model || route.revision !== this.revision.get(provider.id)) {
        throw new Error("The connection changed. Select it again.");
      }
    };
    checkRoute();
    const imageAttached = !settings.textOnly && route.imageAttached && directImageAllowed(provider, model, this.cached(provider.id) ?? []);
    // The timeout covers both attempts. Use one signal for one Go conversation.
    let conversation: AbortSignal | undefined;
    try {
      return await runAnswerFlow(png, settings.timeoutSeconds, model, { signal, ocrExecutable, imageAttached },
        async (_paths, context, attempt, previous, image) => {
          conversation ??= AbortSignal.any([signal, AbortSignal.timeout(settings.timeoutSeconds * 1000)]);
          conversation.throwIfAborted();
          const prompt = outputFormat + "\n" + promptForContext(context, previous, image, attempt);
          checkRoute();
          if (image && !directImageAllowed(provider, model, this.cached(provider.id) ?? [])) {
            throw new Error("Image input changed. Check the model and try again.");
          }
          started();
          const reply = await this.transport.send(provider, key, model, prompt, image ? png : undefined, conversation);
          conversation.throwIfAborted();
          checkRoute();
          return reply;
        });
    } catch (error) {
      signal.throwIfAborted();
      if (conversation?.aborted) throw new Error("The model did not respond in time.");
      throw error;
    }
  }
}

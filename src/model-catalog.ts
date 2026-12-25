import { allowsImageAttachment, assertExecutableIdentity, startHelper, stopHelper, type VerifiedCodexExecutable } from "./codex";
import { normalizeModel } from "./model-options";

const { version } = require("../package.json") as { version: string };

export interface CatalogModel {
  model: string;
  displayName: string;
  reasoningEfforts: { effort: string; description: string }[];
  inputModalities: string[];
  modalitiesKnown?: boolean;
  serviceTiers: { id: string; name: string; description: string }[];
}

export function shouldAttachImage(model: string, models: CatalogModel[]): boolean {
  const selected = normalizeModel(model);
  // A text-only entry takes precedence if different pages disagree.
  return allowsImageAttachment(selected) && !models.some((entry) => entry.model === selected && !entry.inputModalities.includes("image"));
}

export function parseCatalogModels(value: unknown): CatalogModel[] {
  if (!Array.isArray(value)) throw new Error("Codex returned an invalid model catalog.");
  return value.flatMap((entry) => {
    if (!entry || typeof entry.model !== "string" || !entry.model.trim()) return [];
    return [{
      model: entry.model,
      displayName: typeof entry.displayName === "string" ? entry.displayName : entry.model,
      reasoningEfforts: Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts.flatMap((item: { reasoningEffort?: unknown; description?: unknown }) =>
        typeof item?.reasoningEffort === "string" ? [{ effort: item.reasoningEffort, description: typeof item.description === "string" ? item.description : "" }] : []) : [],
      inputModalities: !allowsImageAttachment(entry.model) ? ["text"] :
        Array.isArray(entry.inputModalities) ? entry.inputModalities.filter((item: unknown) => typeof item === "string") : ["text", "image"],
      serviceTiers: Array.isArray(entry.serviceTiers) ? entry.serviceTiers.flatMap((item: { id?: unknown; name?: unknown; description?: unknown }) =>
        typeof item?.id === "string" ? [{ id: item.id, name: typeof item.name === "string" ? item.name : item.id, description: typeof item.description === "string" ? item.description : "" }] : []) : []
    }];
  });
}

// Discovery starts no thread/turn and requests no inference. The process is bounded
// and closed after all pages; it never returns account data to the renderer.
export async function listCodexModels(executable: VerifiedCodexExecutable, signal?: AbortSignal): Promise<CatalogModel[]> {
  signal?.throwIfAborted();
  await assertExecutableIdentity(executable);
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = startHelper(executable.path, ["app-server", "--stdio", "-c", 'model_provider="openai"']);
    let buffer = "", bytes = 0, page = 0;
    let finished = false;
    let failure: Error | undefined;
    const models: CatalogModel[] = [];
    const cursors = new Set<string>();
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      failure = error;
      child.stdin.end();
      stopHelper(child);
    };
    const abort = () => finish(new Error("Cancelled"));
    const timer = setTimeout(() => finish(new Error("Model discovery timed out. Enter a model ID manually or try again.")), 15_000);
    const send = (message: unknown) => {
      if (!finished && !signal?.aborted) child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const nextPage = (cursor?: string) => send({ id: ++page, method: "model/list", params: { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) } });
    signal?.addEventListener("abort", abort, { once: true });
    child.stdin.once("error", () => finish(new Error("Could not request the model catalog.")));
    child.once("error", () => finish(new Error("Could not start model discovery.")));
    child.stderr.resume();
    child.once("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason);
      if (failure) return reject(failure);
      if (!finished) return reject(new Error("Model discovery stopped before the catalog was complete."));
      resolve(models);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (finished) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 2 * 1024 * 1024) { finish(new Error("Model catalog exceeded the size limit.")); return; }
      buffer += chunk;
      let newline: number;
      while (!finished && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const message = JSON.parse(line);
          if (message.id !== page) continue;
          if (message.error) return finish(new Error("Codex could not return the model catalog."));
          if (page === 0) {
            send({ method: "initialized", params: {} }); nextPage();
          } else {
            models.push(...parseCatalogModels(message.result?.data));
            const cursor = message.result?.nextCursor;
            if (!cursor) finish();
            else if (typeof cursor !== "string" || cursors.has(cursor) || page >= 10) finish(new Error("Invalid model catalog pagination."));
            else { cursors.add(cursor); nextPage(cursor); }
          }
        } catch { finish(new Error("Codex returned an invalid model catalog.")); }
      }
    });
    send({ id: 0, method: "initialize", params: { clientInfo: { name: "cheatykitty", version } } });
  });
}

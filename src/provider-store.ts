import { randomUUID } from "node:crypto";
import { constants, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SafeStorage } from "electron";
import { resemblesApiKey, type ProviderConnection, type ProviderDraft } from "./provider-types";

type KeyStorage = Pick<SafeStorage, "isAsyncEncryptionAvailable" | "encryptStringAsync" | "decryptStringAsync">;
type SavedProfile = { provider: ProviderConnection; sealedKey: string | null };

const GO_URL = "https://opencode.ai/inference/go";
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const INVALID_URL = "Use an HTTPS base URL or a local HTTP URL. Remove credentials, query strings and fragments.";
const INVALID_KEY = "Enter a valid API key for this connection.";
const STORAGE_ERROR = "Cannot protect or read the API key. Check access to macOS Keychain.";
const MISSING = "This API connection does not exist.";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;


function checkId(id: string): void {
  if (typeof id !== "string" || !UUID.test(id)) throw new Error("Invalid API connection ID.");
}

function normalizeUrl(url: string): string {
  if (typeof url !== "string" || url.length > 2048 || /\p{C}/u.test(url) || resemblesApiKey(url)) throw new Error(INVALID_URL);
  // Check the original path before URL can remove dot segments or change slashes.
  const parts = /^(https?):\/\/(\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::\d{1,5})?((?:\/[a-z0-9._~-]+)*\/?)$/i.exec(url.trim());
  if (!parts || parts[3].split("/").some((part) => part === "." || part === "..")) throw new Error(INVALID_URL);
  let parsed: URL;
  try { parsed = new URL(url.trim()); } catch { throw new Error(INVALID_URL); }
  const host = parsed.hostname;
  if (parsed.port === "0" || (!host.startsWith("[") && (host !== parts[2].toLowerCase() ||
      host.split(".").some((label) => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))))) {
    throw new Error(INVALID_URL);
  }
  const loopback = host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
  if (!loopback && parsed.protocol !== "https:") throw new Error(INVALID_URL);
  return parsed.origin + parsed.pathname.replace(/\/$/, "");
}

function normalize(draft: ProviderDraft, id: string): ProviderConnection {
  checkId(id);
  const { kind, images } = draft;
  const auth = kind === "go" ? "bearer" : draft.auth;
  if (!["go", "openai", "responses", "anthropic", "gemini"].includes(kind) ||
      !["bearer", "x-api-key", "x-goog-api-key", "api-key", "none"].includes(auth) ||
      !["auto", "text", "image"].includes(images)) throw new Error("Invalid API connection options.");
  const name = typeof draft.name === "string" ? draft.name.normalize("NFKC").trim() : "";
  if (/^codex(?:\s+cli)?$/iu.test(name)) throw new Error("This name is reserved for Codex CLI.");
  if (!name || name.length > 100 || /[\p{C}\p{Zl}\p{Zp}]/u.test(name) || resemblesApiKey(name)) {
    throw new Error("Enter a name for the API connection. Do not include an API key.");
  }
  const baseUrl = kind === "go" ? GO_URL : normalizeUrl(draft.baseUrl);
  return { id, name, kind, baseUrl, auth, images };
}

function checkKey(key: string, provider: ProviderConnection): void {
  if (typeof key !== "string" || !/^[!-~]{1,8192}$/.test(key)) throw new Error(INVALID_KEY);
  if (provider.name === key || (key.length >= 8 && (provider.name.includes(key) || provider.baseUrl.toLowerCase().includes(key.toLowerCase())))) {
    throw new Error("Remove the API key from the name or URL.");
  }
}

function parseFile(text: string): SavedProfile[] {
  const data = JSON.parse(text);
  if (data?.version !== 1 || !Array.isArray(data.profiles) || Object.keys(data).length !== 2) throw new Error();
  const ids = new Set<string>();
  const names = new Set<string>();
  return data.profiles.map((entry: SavedProfile) => {
    const { provider, sealedKey } = entry;
    const valid = normalize(provider, provider.id);
    if (Object.keys(entry).length !== 2 || !isDeepStrictEqual(provider, valid) || ids.has(valid.id) || names.has(valid.name.toLowerCase())) throw new Error();
    if (valid.auth === "none" ? sealedKey !== null :
      typeof sealedKey !== "string" || !sealedKey || Buffer.from(sealedKey, "base64").toString("base64") !== sealedKey) throw new Error();
    ids.add(valid.id);
    names.add(valid.name.toLowerCase());
    return { provider: valid, sealedKey };
  });
}

// Keep all reads, key rotation and updates in order in the main process.
const pending = new Map<string, Promise<void>>();

export class ProviderStore {
  private readonly file: string;

  constructor(userData: string, private readonly storage: KeyStorage) {
    if (!path.isAbsolute(userData)) throw new Error("Use an absolute path for the application data folder.");
    this.file = path.resolve(userData, "providers.json");
  }

  private async run<T>(action: (profiles: SavedProfile[]) => Promise<T>): Promise<T> {
    const result = (pending.get(this.file) ?? Promise.resolve()).then(async () => action(await this.read()));
    const done = result.then(() => {}, () => {});
    pending.set(this.file, done);
    try { return await result; }
    finally { if (pending.get(this.file) === done) pending.delete(this.file); }
  }

  private async read(): Promise<SavedProfile[]> {
    try {
      const file = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > MAX_FILE_BYTES || (info.mode & 0o077) !== 0) throw new Error();
        return parseFile(await file.readFile("utf8"));
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw new Error("Cannot read the saved API connections. Check the file and its permissions.");
    }
  }

  private async write(profiles: SavedProfile[]): Promise<void> {
    const text = JSON.stringify({ version: 1, profiles });
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("The API connections file is too large.");
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const file = await open(temp, "wx", 0o600);
      try {
        try {
          await file.writeFile(text);
          await file.sync();
        } finally { await file.close(); }
        await rename(temp, this.file);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    } catch { throw new Error("Cannot save the API connections. Check the folder permissions."); }
  }

  private async seal(provider: ProviderConnection, key: string): Promise<string> {
    checkKey(key, provider);
    try {
      if (process.platform !== "darwin" || await this.storage.isAsyncEncryptionAvailable() !== true) throw new Error();
      const encrypted = await this.storage.encryptStringAsync(JSON.stringify({ version: 1, provider, key }));
      if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw new Error();
      return encrypted.toString("base64");
    } catch { throw new Error(STORAGE_ERROR); }
  }

  private async unseal({ provider, sealedKey }: SavedProfile) {
    try {
      if (!sealedKey || process.platform !== "darwin" || await this.storage.isAsyncEncryptionAvailable() !== true) throw new Error();
      const { result, shouldReEncrypt } = await this.storage.decryptStringAsync(Buffer.from(sealedKey, "base64"));
      const data = JSON.parse(result);
      // A file edit or a swapped ciphertext must never route a key to another provider.
      if (data?.version !== 1 || !isDeepStrictEqual(data.provider, provider)) throw new Error();
      const key: string = data.key;
      checkKey(key, provider);
      return { key, shouldReEncrypt };
    } catch { throw new Error(STORAGE_ERROR); }
  }

  async list(): Promise<ProviderConnection[]> {
    return this.run(async (profiles) => profiles.map(({ provider }) => provider));
  }

  async save(draft: ProviderDraft): Promise<ProviderConnection> {
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) throw new Error("Invalid API connection.");
    const { id, apiKey } = draft;
    if (apiKey !== undefined && typeof apiKey !== "string") throw new Error(INVALID_KEY);
    const provider = normalize(draft, id === undefined ? randomUUID() : id);
    return this.run(async (profiles) => {
      const current = profiles.find((entry) => entry.provider.id === provider.id);
      if (id !== undefined && !current) throw new Error(MISSING);
      if (profiles.some((entry) => entry !== current && entry.provider.name.toLowerCase() === provider.name.toLowerCase())) {
        throw new Error("This API connection name is in use.");
      }

      let sealedKey: string | null = null;
      if (provider.auth === "none") {
        if (apiKey) throw new Error("Remove the API key to use no authentication.");
      } else {
        let key = apiKey;
        if (!key) {
          const old = current?.provider;
          if (!current || !old || old.kind !== provider.kind || old.baseUrl !== provider.baseUrl || old.auth !== provider.auth) {
            throw new Error(INVALID_KEY);
          }
          key = (await this.unseal(current)).key;
        }
        sealedKey = await this.seal(provider, key);
      }
      const entry = { provider, sealedKey };
      if (current) profiles[profiles.indexOf(current)] = entry;
      else profiles.push(entry);
      await this.write(profiles);
      return provider;
    });
  }

  async remove(id: string): Promise<void> {
    checkId(id);
    return this.run(async (profiles) => {
      const next = profiles.filter((entry) => entry.provider.id !== id);
      if (next.length === profiles.length) throw new Error(MISSING);
      await this.write(next);
    });
  }

  async resolve(id: string): Promise<{ provider: ProviderConnection; key: string }> {
    checkId(id);
    return this.run(async (profiles) => {
      const entry = profiles.find((item) => item.provider.id === id);
      if (!entry) throw new Error(MISSING);
      if (entry.provider.auth === "none") return { provider: entry.provider, key: "" };
      const { key, shouldReEncrypt } = await this.unseal(entry);
      if (shouldReEncrypt) {
        entry.sealedKey = await this.seal(entry.provider, key);
        await this.write(profiles);
      }
      return { provider: entry.provider, key };
    });
  }
}

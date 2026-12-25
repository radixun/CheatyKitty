import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Settings } from "./types";
import { DEFAULT_MODEL, DEFAULT_REASONING_EFFORT, normalizeModel, normalizeReasoningEffort } from "./model-options";
import { resemblesApiKey } from "./provider-types";

export const DEFAULT_SETTINGS: Settings = {
  providerId: "codex",
  codexPath: "",
  timeoutSeconds: 90,
  captureMode: "display",
  textOnly: false,
  model: DEFAULT_MODEL,
  reasoningEffort: DEFAULT_REASONING_EFFORT,
  fastMode: false,
  autoIntervalSeconds: 5,
  overlayOpacity: 1,
  interactionMode: "manual",
  manualShortcut: "CommandOrControl+Shift+Space",
  resultLayout: "question-answer"
};

export function sanitizeOpacity(value: unknown): number {
  const opacity = typeof value === "string" ? Number.parseFloat(value) : Number(value);
  if (!Number.isFinite(opacity)) return DEFAULT_SETTINGS.overlayOpacity;
  return Math.round(Math.max(0.25, Math.min(1, opacity)) * 100) / 100;
}

export function sanitizeAutoInterval(value: unknown): number {
  const seconds = typeof value === "string" ? Number.parseInt(value, 10) : Number(value);
  if (!Number.isFinite(seconds)) return DEFAULT_SETTINGS.autoIntervalSeconds;
  return Math.max(3, Math.min(15, Math.round(seconds)));
}

type SettingsInput = Partial<Settings> & { codexExecutable?: unknown; codexCliPath?: unknown };

function validProviderId(value: unknown): value is string {
  return value === "codex" || (typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value));
}

function unavailableSettings(): Settings {
  return { ...DEFAULT_SETTINGS, providerId: "missing", textOnly: true };
}

export function sanitizeSettings(settings: SettingsInput): Settings {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return unavailableSettings();
  // Legacy settings had no provider or model history. API profiles always specify the image policy.
  if (settings.providerId === undefined && settings.recentModels !== undefined) return unavailableSettings();
  const providerId = settings.providerId === undefined ? "codex" : settings.providerId;
  if (!validProviderId(providerId)) return unavailableSettings();
  if ((providerId !== "codex" || settings.textOnly !== undefined) && typeof settings.textOnly !== "boolean") {
    return unavailableSettings();
  }
  if (typeof settings.model === "string" && resemblesApiKey(settings.model)) return unavailableSettings();
  const legacyPath = typeof settings.codexExecutable === "string" ? settings.codexExecutable :
    typeof settings.codexCliPath === "string" ? settings.codexCliPath : "";
  const interactionMode = settings.interactionMode === "auto" ? "auto" : "manual";
  const recent = Object.entries(settings.recentModels ?? {}).filter(([id, value]) =>
    validProviderId(id) && typeof value === "string" && value.trim() && value.length <= 256 && !resemblesApiKey(value)
  ).slice(-100);
  return {
    providerId,
    ...(recent.length && { recentModels: Object.fromEntries(recent) }),
    codexPath: typeof settings.codexPath === "string" ? settings.codexPath.trim() : legacyPath.trim(),
    timeoutSeconds: Number.isFinite(settings.timeoutSeconds) ? Math.max(15, Math.min(300, Number(settings.timeoutSeconds))) : 90,
    captureMode: interactionMode === "auto" ? "display" : settings.captureMode === "area" ? "area" : "display",
    textOnly: settings.textOnly === true,
    model: providerId === "codex" ? normalizeModel(settings.model) : typeof settings.model === "string" ? settings.model.trim() : "",
    reasoningEffort: normalizeReasoningEffort(settings.reasoningEffort),
    fastMode: settings.fastMode === true,
    autoIntervalSeconds: sanitizeAutoInterval(settings.autoIntervalSeconds),
    overlayOpacity: sanitizeOpacity(settings.overlayOpacity),
    interactionMode,
    manualShortcut: typeof settings.manualShortcut === "string" && settings.manualShortcut.trim()
      ? settings.manualShortcut.trim().slice(0, 128)
      : DEFAULT_SETTINGS.manualShortcut,
    resultLayout: settings.resultLayout === "answer-only" ? "answer-only" : "question-answer"
  };
}

export async function loadSettingsWithFallback(primaryUserData: string, legacyUserData: string): Promise<{ settings: Settings; migrated: boolean }> {
  for (const [directory, migrated] of [[primaryUserData, false], [legacyUserData, true]] as const) {
    try {
      const bytes = await readFile(path.join(directory, "settings.json"));
      const settings = sanitizeSettings(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      if (settings.providerId === "missing") return { settings, migrated: false };
      if (migrated) settings.codexPath = "";
      return { settings, migrated };
    } catch (error) {
      if (!isMissingFile(error)) return { settings: unavailableSettings(), migrated: false };
    }
  }
  return { settings: { ...DEFAULT_SETTINGS }, migrated: false };
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT");
}

export async function saveSettings(userData: string, settings: Settings): Promise<Settings> {
  const sanitized = sanitizeSettings(settings);
  await mkdir(userData, { recursive: true, mode: 0o700 });
  const target = path.join(userData, "settings.json");
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(sanitized, null, 2), { mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return sanitized;
}

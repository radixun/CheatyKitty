export type CaptureMode = "display" | "area";
export type InteractionMode = "manual" | "auto";
export type ResultLayout = "question-answer" | "answer-only";
import type { ModelId, ReasoningEffort } from "./model-options";

export interface Settings {
  providerId: string;
  recentModels?: Record<string, string>;
  codexPath: string;
  timeoutSeconds: number;
  captureMode: CaptureMode;
  textOnly: boolean;
  model: ModelId;
  reasoningEffort: ReasoningEffort;
  fastMode: boolean;
  autoIntervalSeconds: number;
  overlayOpacity: number;
  interactionMode: InteractionMode;
  manualShortcut: string;
  resultLayout: ResultLayout;
}

export interface QaAnswer {
  questionText: string;
  label: string;
  text: string;
  confidence: number | null;
  needsReview?: boolean;
  raw: string;
}

export interface CodexDiagnostic {
  resolvedPath: string;
  source: string;
  status: "ready" | "not-found" | "not-executable" | "wrong-binary" | "error";
  version: string;
  authStatus: "authenticated" | "not-authenticated" | "unknown";
  modelStatus: string;
  connectionStatus: string;
  message: string;
}

export interface CodexTestResult {
  connectionStatus: "connected" | "wrong-binary" | "not-authenticated" | "model-unavailable" | "network-error" | "timeout" | "error";
  modelStatus: string;
  message: string;
}

export type OverlayState = { settingsOpen: boolean; provider: string; inputMode: string } & (
  | { kind: "ready"; detail?: string; retainedAnswer?: QaAnswer; model: string; mode: InteractionMode; shortcut: string; autoActive: boolean; autoIntervalSeconds: number; resultLayout: ResultLayout }
  | { kind: "capturing"; retainedAnswer?: QaAnswer; model: string; mode: InteractionMode; shortcut: string; autoActive: boolean; autoIntervalSeconds: number; resultLayout: ResultLayout }
  | { kind: "thinking"; retainedAnswer?: QaAnswer; model: string; mode: InteractionMode; shortcut: string; autoActive: boolean; autoIntervalSeconds: number; resultLayout: ResultLayout }
  | { kind: "answer"; answer: QaAnswer; model: string; mode: InteractionMode; shortcut: string; autoActive: boolean; autoIntervalSeconds: number; resultLayout: ResultLayout }
  | { kind: "cancelled"; requestStarted: boolean; retainedAnswer?: QaAnswer; model: string; mode: InteractionMode; shortcut: string; autoActive: boolean; autoIntervalSeconds: number; resultLayout: ResultLayout }
  | { kind: "error"; shortcutError?: boolean; message: string; retainedAnswer?: QaAnswer; model: string; mode: InteractionMode; shortcut: string; autoActive: boolean; autoIntervalSeconds: number; resultLayout: ResultLayout });

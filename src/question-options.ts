import type { QaAnswer } from "./types";

export interface OcrLine { text: string; confidence: number; x?: number; y?: number; width?: number; height?: number }
export interface AnswerOption { label: string; text: string }
export interface QuestionContext { lines: OcrLine[]; questionText: string; options: AnswerOption[]; orderedOptions?: AnswerOption[]; ocrText: string; ocrAvailable?: boolean; ocrDiagnostic?: string }

const OPTION_PATTERN = /^(?!\d+\s*\.\d)([A-ZА-ЯЁ]|\d{1,3})\s*([.)\]:—-]|_(?=\s))\s*(.+)$/iu;
const INLINE_OPTION_PATTERN = /(?:^|\s)([A-ZА-ЯЁ]|\d{1,3})\s*([.)\]:—_-])\s+(.+?)(?=\s+(?:[A-ZА-ЯЁ]|\d{1,3})\s*[.)\]:—_-]\s|$)/giu;
const LATIN_ORDER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LETTER_ORDER = LATIN_ORDER + "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ";
const LATIN_EQUIVALENTS: Record<string, string> = { А: "A", В: "B", С: "C" };

interface PositionedOption extends AnswerOption { lineIndex: number; line: OcrLine; separator: string }

function normalize(value: string): string {
  // Case, signs and superscripts can change the answer.
  return value.normalize("NFC").trim();
}

function collapseDuplicate(value: string): string {
  const text = value.trim();
  const match = text.match(/^(.+?)\s+—\s+(.+)$/u);
  return match && match[1] === match[2] ? match[1] : text;
}

function labelPosition(label: string): { kind: "number" | "letter"; value: number } | null {
  if (/^\d{1,3}$/u.test(label)) return { kind: "number", value: Number(label) };
  const index = LETTER_ORDER.indexOf(label.toUpperCase());
  return index >= 0 ? { kind: "letter", value: index } : null;
}

function hasCoherentGeometry(group: PositionedOption[]): boolean {
  const hasGeometry = group.every(({ line }) => [line.x, line.y, line.height].every((value) => typeof value === "number" && Number.isFinite(value)));
  if (!hasGeometry) return true;
  const firstHeight = group[0].line.height ?? 1;
  return group.every(({ line }, index) => {
    const heightRatio = (line.height ?? 0) / firstHeight;
    if (Math.abs((line.x ?? 0) - (group[0].line.x ?? 0)) > .035 || heightRatio < .55 || heightRatio > 1.8) return false;
    if (index === 0) return true;
    const gap = (group[index - 1].line.y ?? 0) - (line.y ?? 0);
    return gap > .004 && gap <= .2;
  });
}

function latinLabel(label: string): string {
  return LATIN_EQUIVALENTS[label] ?? label;
}

function hasLatinSequence(choices: AnswerOption[]): boolean {
  return choices.length >= 3 && choices.every(({ label }, index) => latinLabel(label) === LATIN_ORDER[index]);
}

function twoColumnChoices(candidates: PositionedOption[]): PositionedOption[] | null {
  if (candidates.length !== 4 || candidates.some(({ line }) => line.x == null || line.y == null || line.height == null)) return null;
  const rows = [...candidates].sort((a, b) => b.line.y! - a.line.y!);
  const byX = (a: PositionedOption, b: PositionedOption) => a.line.x! - b.line.x!;
  const [a, b] = rows.slice(0, 2).sort(byX);
  const [c, d] = rows.slice(2).sort(byX);
  const isRow = (left: OcrLine, right: OcrLine) => right.x! - left.x! >= .08 && Math.abs(left.y! - right.y!) <= .012;
  if (!isRow(a.line, b.line) || !isRow(c.line, d.line) || !hasCoherentGeometry([a, c]) || !hasCoherentGeometry([b, d])) return null;
  const grid = [a, b, c, d];
  const labels = grid.map((choice) => choice.label).join("");
  return labels === "1234" || labels === "АБВГ" || hasLatinSequence(grid) ? grid : null;
}

function bestSequentialCluster(candidates: PositionedOption[]): PositionedOption[] {
  const grid = twoColumnChoices(candidates);
  if (grid) return grid;
  // Vision can mix the Cyrillic and Latin forms of A, B and C. Check the
  // whole sequence and preserve the original labels and answer text.
  if (hasLatinSequence(candidates) && hasCoherentGeometry(candidates)) return candidates;
  const groups: PositionedOption[][] = [];
  for (let start = 0; start < candidates.length; start += 1) {
    const initialPosition = labelPosition(candidates[start].label);
    if (!initialPosition || (initialPosition.kind === "number" && initialPosition.value < 1)) continue;
    const group = [candidates[start]];
    let previousPosition = initialPosition;
    for (let index = start + 1; index < candidates.length; index += 1) {
      const position = labelPosition(candidates[index].label);
      if (!position || position.kind !== previousPosition.kind || position.value !== previousPosition.value + 1) continue;
      const proposed = [...group, candidates[index]];
      if (!hasCoherentGeometry(proposed)) continue;
      group.push(candidates[index]);
      previousPosition = position;
    }
    // Vision can read a period as an underscore. Require a sequence of three
    // choices before accepting the weaker separator.
    if (group.length >= 3 || (group.length === 2 && group.every((option) => option.separator !== "_"))) groups.push(group);
  }
  return groups.sort((left, right) => right.length - left.length ||
    right.reduce((sum, option) => sum + option.text.length, 0) - left.reduce((sum, option) => sum + option.text.length, 0))[0] ?? [];
}

function inferOrderedUnlabeledOptions(lines: OcrLine[]): OcrLine[] {
  const questionEnd = lines.reduce((last, line, index) => /[?？]$/u.test(line.text) ? index : last, 0);
  const positioned = lines.slice(questionEnd + 1).filter((line) =>
    line.confidence >= .45 &&
    [line.x, line.y, line.width, line.height].every((value) => typeof value === "number" && Number.isFinite(value)) &&
    (line.height ?? 0) >= .012
  );
  const candidates: OcrLine[][] = [];
  for (let start = 0; start < positioned.length; start += 1) {
    const group = [positioned[start]];
    for (let index = start + 1; index < positioned.length; index += 1) {
      const first = group[0];
      const previous = group.at(-1)!;
      const current = positioned[index];
      const heightRatio = (current.height ?? 0) / (first.height ?? 1);
      const verticalGap = (previous.y ?? 0) - (current.y ?? 0);
      const minimumCardGap = Math.max(.018, (first.height ?? 0) * 1.45);
      const maximumCardGap = Math.max(.09, (first.height ?? 0) * 4.5);
      if (Math.abs((current.x ?? 0) - (first.x ?? 0)) <= .008 && heightRatio >= .8 && heightRatio <= 1.25 && verticalGap >= minimumCardGap && verticalGap <= maximumCardGap) {
        group.push(current);
      }
    }
    if (group.length >= 3 && group.length <= 8) candidates.push(group);
  }
  const best = candidates.sort((left, right) => {
    const score = (group: OcrLine[]) => group.reduce((total, line) => total + Math.min(line.text.length, 120), 0) * Math.min(group.length, 5);
    return score(right) - score(left);
  })[0];
  return best ?? [];
}

export function parseOcrPayload(raw: string): QuestionContext {
  let payload: unknown;
  try { payload = JSON.parse(raw); }
  catch { throw new Error("Local Vision OCR returned invalid JSON."); }
  const entries = (payload as { lines?: unknown })?.lines;
  if (!Array.isArray(entries)) throw new Error("Local Vision OCR returned no line list.");
  const lines: OcrLine[] = entries.map((entry) => {
    if (!entry || typeof entry !== "object" || typeof entry.text !== "string") {
      throw new Error("Local Vision OCR returned an invalid text line.");
    }
    const record = entry as Record<string, unknown>;
    const number = (key: string): number | undefined => typeof record[key] === "number" && Number.isFinite(record[key]) ? Number(record[key]) : undefined;
    return { text: entry.text.trim(), confidence: number("confidence") ?? 0, x: number("x"), y: number("y"), width: number("width"), height: number("height") };
  }).filter((line) => line.text);
  const ocrText = lines.map((line) => line.text).join("\n");
  if (lines.length < 1 || ocrText.replace(/\s/g, "").length < 8) throw new Error("Local Vision OCR could not extract enough question text. Try a larger capture area or clearer text.");
  const lineCandidates: PositionedOption[] = [];
  lines.forEach((line, index) => {
    const match = line.text.match(OPTION_PATTERN);
    if (!match) return;
    lineCandidates.push({ label: match[1].toUpperCase(), separator: match[2], text: match[3].trim(), lineIndex: index, line });
  });
  const lineCluster = bestSequentialCluster(lineCandidates);
  const options: AnswerOption[] = lineCluster.map(({ label, text }) => ({ label, text }));
  const firstOptionIndex = lineCluster[0]?.lineIndex ?? -1;
  let questionText = (firstOptionIndex >= 0 ? lines.slice(0, firstOptionIndex) : lines).map((line) => line.text).join(" ").trim();
  if (options.length === 0) {
    const inlineGroups = lines.map((line, lineIndex) => {
      const matches = [...line.text.matchAll(INLINE_OPTION_PATTERN)];
      const candidates = matches.map((match) => ({ label: match[1].toUpperCase(), separator: match[2], text: match[3].trim(), lineIndex, line: { text: line.text, confidence: line.confidence } }));
      return { lineIndex, line, matches, cluster: bestSequentialCluster(candidates) };
    }).filter(({ cluster }) => cluster.length >= 2)
      .sort((left, right) => right.cluster.length - left.cluster.length || right.cluster.reduce((sum, option) => sum + option.text.length, 0) - left.cluster.reduce((sum, option) => sum + option.text.length, 0));
    const inline = inlineGroups[0];
    if (inline) {
      options.push(...inline.cluster.map(({ label, text }) => ({ label, text })));
      const prefix = inline.line.text.slice(0, inline.matches[0]?.index ?? 0).trim();
      questionText = [...lines.slice(0, inline.lineIndex).map((line) => line.text), prefix].filter(Boolean).join(" ").trim();
    }
  }
  const orderedLines = options.length === 0 ? inferOrderedUnlabeledOptions(lines) : [];
  const orderedOptions = orderedLines.map((line, index) => ({ label: String(index + 1), text: line.text }));
  if (orderedLines.length) questionText = lines.slice(0, lines.indexOf(orderedLines[0])).map((line) => line.text).join(" ");
  return { lines, questionText, options, orderedOptions, ocrText, ocrAvailable: true };
}

export class AnswerResolutionError extends Error {}

export type AnswerAuthority = "vision-image" | "ocr-text";
export interface ReconcileOptions { finalAttempt?: boolean; authority?: AnswerAuthority }

export function reconcileAnswer(answer: QaAnswer, context: QuestionContext, options: ReconcileOptions = {}): QaAnswer {
  const questionText = answer.questionText.trim() || context.questionText.trim();
  const label = answer.label.trim().toUpperCase();
  const text = answer.text.trim();
  if (!questionText) throw new AnswerResolutionError("The question text was empty.");
  if (!text) throw new AnswerResolutionError("The returned answer text was empty.");
  if (label && !/^(?:[A-ZА-ЯЁ]|[1-9]\d{0,2})$/u.test(label)) {
    throw new AnswerResolutionError("The returned option label is invalid.");
  }

  const result = { ...answer, questionText, label, text };
  const vision = options.authority === "vision-image";
  const choices = context.options.length ? context.options : context.orderedOptions ?? [];
  if (!choices.length) {
    // Without a reliable list OCR cannot confirm a printed label or an ordinal.
    if (!vision && label) return { ...result, label: "", needsReview: true };
    return result;
  }

  const needle = normalize(text);
  const matches = choices.filter((choice) => normalize(choice.text) === needle);
  const latin = hasLatinSequence(choices);
  if (label && matches.some((choice) => choice.label === label || (latin && latinLabel(choice.label) === latinLabel(label)))) return result;
  if (!label && !vision) {
    if (matches.length === 1) return { ...result, label: matches[0].label };
    // Only repair a duplicate if no printed choice contains the full expression.
    const single = collapseDuplicate(text);
    if (!matches.length && single !== text) {
      const exact = choices.filter((choice) => choice.text === single);
      if (exact.length === 1) return { ...result, label: exact[0].label, text: single };
    }
  }

  // OCR can omit or reorder a choice. Never change the model's image answer
  // to agree with OCR. Give an unlabeled, unmatched answer one repair attempt.
  if (vision && (label || options.finalAttempt)) return { ...result, needsReview: true };
  if (label) throw new AnswerResolutionError("The returned option label conflicts with the visible answer text.");
  if (matches.length > 1) throw new AnswerResolutionError("The returned answer text matches multiple visible options.");
  throw new AnswerResolutionError("The returned answer could not be matched to one visible option.");
}

export function formatAnswer(answer: Pick<QaAnswer, "label" | "text">): string {
  const label = answer.label.trim();
  const text = answer.text.trim();
  if (!label) return text || "No answer returned.";
  if (normalize(label) === normalize(text)) return text || "No answer returned.";
  return `${label} — ${text || "No answer returned."}`;
}

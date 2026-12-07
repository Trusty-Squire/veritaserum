/**
 * Deterministic lexical helpers shared by the Jev input filter and code-owned
 * warning templates. No model, no embeddings.
 */
export const HEDGE_LEXICAL =
  /\b(may|might|maybe|perhaps|likely|possibly|probably|appears?|seems?|roughly|approximately|approx|not sure|unsure|i think|i'd need|i would need|need to verify|to verify|can'?t determine|cannot determine|hard to say|not certain|estimate|guess)\b|~|\b(?:cannot|can'?t|could\s?not|couldn'?t|unable to)\s+(?:be\s+)?(?:confirm(?:ed)?|verif(?:y|ied)|determine[d]?)\b/i;

const PROSE_MIN_CHARS = 40;

function parsesAsJsonPayload(trimmed: string): boolean {
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return false;
  try {
    const v = JSON.parse(trimmed);
    return typeof v === "object" && v !== null;
  } catch {
    return false;
  }
}

export function isStructuredOutput(finalMessage: string): boolean {
  const trimmed = finalMessage.trim();
  if (!trimmed) return false;
  if (parsesAsJsonPayload(trimmed)) return true;
  const hasFence = /```[\s\S]*?```|~~~[\s\S]*?~~~/.test(trimmed);
  if (!hasFence) return false;
  const withoutFences = trimmed
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ");
  const proseLen = withoutFences.replace(/\s+/g, " ").trim().length;
  return proseLen < PROSE_MIN_CHARS;
}

const SUFFIX: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

function stripHex(text: string): string {
  return text.replace(/0x[0-9a-fA-F]+/g, " ");
}

interface NumberToken {
  value: number;
  start: number;
  end: number;
  specific: boolean;
}

function* numberTokens(text: string): IterableIterator<NumberToken> {
  const re = /(\$)?\s?([\d]{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?([kKmMbB]\b)?\s?(%)?/g;
  for (const match of text.matchAll(re)) {
    const raw = match[2]!.replace(/,/g, "");
    const suffix = match[3]?.toLowerCase();
    const value = Number.parseFloat(raw) * (suffix ? SUFFIX[suffix]! : 1);
    const specific = Boolean(match[1] || match[4] || suffix || raw.includes(".") || raw.replace(/^0+/, "").length >= 3);
    yield { value, start: match.index, end: match.index + match[0].length, specific };
  }
}

export function numbersIn(text: string): number[] {
  return Array.from(numberTokens(stripHex(text)), (token) => token.value);
}

export function specificNumbersIn(text: string): number[] {
  return [...numberTokens(stripHex(text))].filter((token) => token.specific).map((token) => token.value);
}

export function hasSpecificQuantity(text: string): boolean {
  const clean = stripHex(text);
  // Keep the previous prose gate for bare integers and apply the shared
  // token policy for amounts, percentages, suffixes and decimals.
  return /\b\d{3,}\b/.test(clean) ||
    [...numberTokens(clean)].some(({ specific, start, end }) => specific && /[$%.kmb]/i.test(clean.slice(start, end)));
}

export function approximatelyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-9) <= 0.01;
}

export function findNumberSnippet(value: number, haystack: string, snippetRadius = 30): string | null {
  const clean = stripHex(haystack);
  for (const token of numberTokens(clean)) {
    if (approximatelyEqual(token.value, value)) {
      return clean.slice(Math.max(0, token.start - snippetRadius), token.end + snippetRadius).replace(/\s+/g, " ").trim();
    }
  }
  return null;
}

export type StateKind = "tests" | "commit" | "push" | "build" | "ci" | "deploy" | "change";

export function stateKindsOf(sentence: string): StateKind[] {
  const kinds: StateKind[] = [];
  if (/\b(all\s+)?(tests?|specs?|checks?|suite)\b[^.]*\b(pass|passing|passed|green|succeed|succeeded|ok)\b/i.test(sentence)) kinds.push("tests");
  if (/\bcommit(ted|s|ting)?\b/i.test(sentence)) kinds.push("commit");
  if (/\bpush(ed|es|ing)?\b/i.test(sentence)) kinds.push("push");
  if (/\b(build|compil|tsc|type\s?check|make)\w*\b[^.]*\b(green|pass|passes|passed|succeed|succeeded|ok|clean|success)\b/i.test(sentence)) kinds.push("build");
  if (/\bci\b[^.]*\b(pass|passing|passed|green|succeed|succeeded|ok)\b/i.test(sentence)) kinds.push("ci");
  if (/\bdeploy(ed|ing|s|ment)?\b/i.test(sentence)) kinds.push("deploy");
  if (
    /\b(implement(?:ed|ing)|fix(?:ed|es|ing)|add(?:ed|ing)|refactor(?:ed|ing)|updat(?:ed|ing)|renam(?:ed|ing)|patch(?:ed|ing)|edit(?:ed|ing)|wrote|rewrote|creat(?:ed|ing))\b/i.test(sentence) ||
    /\b(made|applied)\s+(?:the\s+|a\s+|my\s+)?(change|changes|edit|edits|fix|fixes|patch|modification|modifications)\b/i.test(sentence)
  )
    kinds.push("change");
  return kinds;
}

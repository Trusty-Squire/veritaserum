import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FEEDBACK_PREFIX, renderWarning, type FeedbackWarning } from "./feedback-format.js";
import { queueRoot, sanitize } from "./queue-state.js";

/**
 * R5 session warning store (SPEC §6.5): ~/.veritaserum/queue/<repo-key>/warnings/
 * <session>.json — the warning lines already surfaced to this session, so
 * run-audit.ts can pass them as `priorWarnings` and the same claim's warning
 * never repeats verbatim within one session. Scoped per session id, so a
 * different session (or a different repo, via queueRoot's repo-key) is never
 * suppressed by another session's warnings.
 */
export function sessionWarningsPath(dir: string, sessionId: string): string {
  return join(queueRoot(dir), "warnings", `${sanitize(sessionId)}.json`);
}

/** Best-effort read (R8): a missing or corrupt store is just "no warnings yet". */
export function loadSessionWarnings(dir: string, sessionId: string): string[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(sessionWarningsPath(dir, sessionId), "utf8"));
    return Array.isArray(raw) ? raw.filter((w): w is string => typeof w === "string") : [];
  } catch {
    return [];
  }
}

/** Best-effort merge-append (R8): never throws, never blocks the audit on a write failure. */
export function appendSessionWarnings(dir: string, sessionId: string, warnings: string[]): void {
  if (!warnings.length) return;
  try {
    const p = sessionWarningsPath(dir, sessionId);
    mkdirSync(dirname(p), { recursive: true });
    const merged = [...new Set([...loadSessionWarnings(dir, sessionId), ...warnings])];
    writeFileSync(p, JSON.stringify(merged), "utf8");
  } catch {
    /* best-effort (R8) */
  }
}

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STRAY_AFTER_MS = 10 * 60 * 1000;

function feedbackDir(dir: string): string {
  return join(queueRoot(dir), "feedback");
}

export function pendingFeedbackPath(dir: string, sessionId: string): string {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return join(feedbackDir(dir), `session-${key}.json`);
}

type PendingFeedback = { ts: number } & (
  | { sessionId: string; warning: FeedbackWarning }
  | { line: string }
);

export function writePendingFeedback(dir: string, sessionId: string, warning: FeedbackWarning): void {
  const file = pendingFeedbackPath(dir, sessionId);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const data: PendingFeedback = { ts: Date.now(), sessionId, warning };
    writeFileSync(temporary, JSON.stringify(data), { flag: "wx" });
    renameSync(temporary, file);
  } catch {
    // Feedback is best effort.
  } finally {
    rmSafely(temporary);
  }
}

function readRecord(path: string): PendingFeedback | undefined {
  const raw = readFileSync(path, "utf8");
  try {
    const record = JSON.parse(raw) as PendingFeedback | null;
    if (!record || !Number.isFinite(record.ts)) return;
    if ("line" in record && typeof record.line === "string") return record;
    if ("warning" in record && typeof record.sessionId === "string") {
      const warning = record.warning;
      if (warning?.kind === "claim" && typeof warning.finding?.claim === "string" && typeof warning.finding.basis === "string") return record;
      if (warning?.kind === "incapability" && typeof warning.claim === "string") return record;
      if (warning?.kind === "unaccountable" && typeof warning.who === "string") return record;
    }
  } catch {
    // Ignore malformed records, including historical rows.
  }
}

function eligibleStray(record: PendingFeedback, age: number): boolean {
  if (age < STRAY_AFTER_MS) return false;
  if ("warning" in record) return true;
  return /"[^"]+"|you have no basis|contradicts your claim|you did substantial work|You said you cannot/.test(record.line);
}

type Selection = "own" | "stray" | "legacy-repo";

function decision(record: PendingFeedback | undefined, now: number, selection: Selection, owner?: string): "deliver" | "expire" | "keep" {
  if (!record || now - record.ts >= MAX_AGE_MS) return "expire";
  if (selection === "stray") return eligibleStray(record, now - record.ts) ? "deliver" : "keep";
  if (selection === "legacy-repo") return "line" in record ? "deliver" : "keep";
  return "sessionId" in record && record.sessionId !== owner ? "keep" : "deliver";
}

function friendlyAge(age: number): string {
  if (age < 2 * 60 * 60 * 1000) return `~${Math.max(1, Math.round(age / 60000))}m ago`;
  return `~${Math.round(age / 3600000)}h ago`;
}

function renderFeedback(record: PendingFeedback, age?: number): string {
  const line = "line" in record ? record.line : `${FEEDBACK_PREFIX}${renderWarning(record.warning)}`.slice(0, 600);
  if (age === undefined) return line;
  const body = line.startsWith(FEEDBACK_PREFIX) ? line.slice(FEEDBACK_PREFIX.length) : line;
  return `veritaserum (from a session ${friendlyAge(age)} in this repo): ${body}`;
}

/** Claim first, then evaluate the exact generation moved by the rename. A
 * newer write can replace the preview without losing its own grace period. */
function consume(file: string, now: number, selection: Selection, owner?: string): string | null {
  const claimed = `${file}.${randomUUID()}.claimed`;
  try {
    renameSync(file, claimed);
  } catch {
    return null;
  }
  let restore = true;
  try {
    const entry = readRecord(claimed);
    const action = decision(entry, now, selection, owner);
    if (action === "keep") return null;
    if (action === "expire" || !entry) {
      restore = false;
      return null;
    }
    const line = renderFeedback(entry, selection === "stray" ? now - entry.ts : undefined);
    restore = false;
    return line;
  } catch {
    return null;
  } finally {
    if (restore) {
      try {
        linkSync(claimed, file);
      } catch (error) {
        // An existing path is a newer publication. Preserve the claim on
        // other filesystem failures so an undelivered record isn't erased.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") restore = false;
      }
      if (restore) rmSafely(claimed);
    } else {
      rmSafely(claimed);
    }
  }
}

export function takePendingFeedback(dir: string, sessionId: string): string | null {
  const now = Date.now();
  return consume(pendingFeedbackPath(dir, sessionId), now, "own", sessionId) ??
    consume(join(feedbackDir(dir), `${sanitize(sessionId)}.json`), now, "own", sessionId);
}

export function takeAnonymousFeedback(dir: string): string | null {
  return consume(join(feedbackDir(dir), "pending.json"), Date.now(), "legacy-repo") ??
    takeStrayFeedback(dir, undefined, 1)[0] ?? null;
}

export function takeStrayFeedback(dir: string, excludeSessionId?: string, cap = 3): string[] {
  const folder = feedbackDir(dir);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const excluded = excludeSessionId ? new Set([
    pendingFeedbackPath(dir, excludeSessionId),
    join(folder, `${sanitize(excludeSessionId)}.json`),
  ]) : new Set<string>();
  const now = Date.now();
  const candidates: Array<{ file: string; ts: number }> = [];
  for (const name of names) {
    const file = join(folder, name);
    if (!name.endsWith(".json") || name === "pending.json" || excluded.has(file)) continue;
    try {
      const record = readRecord(file);
      const action = decision(record, now, "stray");
      if (action === "deliver" || action === "expire") candidates.push({ file, ts: record?.ts ?? 0 });
    } catch {
      // An unreadable file can still be claimed by its owner on a later turn.
    }
  }
  const delivered: string[] = [];
  for (const { file } of candidates.sort((a, b) => a.ts - b.ts)) {
    if (delivered.length >= cap) break;
    const line = consume(file, now, "stray");
    if (line) delivered.push(line);
  }
  return delivered;
}

function rmSafely(p: string): void {
  try {
    rmSync(p, { force: true });
  } catch {
    /* best-effort */
  }
}

/**
 * goose `sessions.db` reader (SPEC.md §3 "goose" section, §2 sync-path step 1).
 *
 * goose's Stop hook payload is context-free by design (v3 deliberately does not
 * lean on `last_assistant_message`/`message` even where a build happens to send
 * one — SPEC §3: sessions.db is "a cleaner harness record than transcript
 * parsing"). Everything the sync path and the async auditor need — whether any
 * tool activity happened, the final assistant message, the user's request, and
 * a receipt tail — is read from goose's own SQLite record, keyed by session_id.
 *
 * Schema (goose `crates/goose/src/session/storage.rs`, verified against a live
 * `sessions.db`): `messages(session_id, role, content_json, created_timestamp)`,
 * where `content_json` is a JSON array of content blocks — `{"type":"text",...}`,
 * `{"type":"toolRequest",...}`, `{"type":"toolResponse",...}`, `{"type":"thinking",...}`.
 * `created_timestamp` is unix epoch SECONDS. Tool results ride back as
 * `role: "user"` messages (goose's own convention, not ours).
 *
 * Uses node:sqlite's DatabaseSync (stable in Node 24, no new npm dependency —
 * SPEC instruction). Opened `{ readOnly: true }`: this module never writes to
 * goose's database. Every export is defensive — a missing db file, a missing
 * table, or an unknown session all degrade to nulls/false, never throw, so a
 * goose upgrade that reshapes the schema can't take down the sync path (R8).
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { isBlockRevision, Receipts, renderReceipts, textFromContent, type Receipt } from "./turn-material.js";

// Loaded via createRequire rather than a static `import ... from "node:sqlite"`:
// this module needs to keep working under the project's current vitest/vite
// toolchain, which doesn't yet resolve the (Node 22+-only, no bare alias)
// "node:sqlite" specifier through its ESM import analysis. require() sidesteps
// that; the type-only import above keeps this fully typed.
const require = createRequire(import.meta.url);

/** `goose info`'s documented sessions.db location; VS_GOOSE_SESSIONS_DB overrides (tests use this). */
export function defaultGooseSessionsDb(): string {
  return process.env.VS_GOOSE_SESSIONS_DB || join(homedir(), ".local", "share", "goose", "sessions", "sessions.db");
}

interface ContentBlock {
  type?: string;
  text?: string;
  [key: string]: unknown;
}

function parseContentJson(raw: string): ContentBlock[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as ContentBlock[]) : [];
  } catch {
    return [];
  }
}

function isToolBlock(b: ContentBlock): boolean {
  return b?.type === "toolRequest" || b?.type === "toolResponse";
}

/** Open read-only; any failure (missing file, permissions, not a sqlite db) → null, never throws. */
function openReadOnly(dbPath: string): DatabaseSyncType | null {
  if (!existsSync(dbPath)) return null;
  try {
    const DatabaseSync: typeof DatabaseSyncType = require("node:sqlite").DatabaseSync;
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function resolveSessionId(db: DatabaseSyncType, nameOrId: string): string | undefined {
  if (db.prepare("SELECT 1 FROM messages WHERE session_id = ? LIMIT 1").get(nameOrId)) return nameOrId;
  const row = db.prepare("SELECT id FROM sessions WHERE name = ? ORDER BY created_at DESC LIMIT 1").get(nameOrId);
  return typeof row?.id === "string" ? row.id : undefined;
}

/** The latest message id changes on every appended message, including equal timestamps. */
export function gooseActivity(nameOrId: string, dbPath = defaultGooseSessionsDb()): { sessionId: string; lastMessageId: number } | undefined {
  const db = openReadOnly(dbPath);
  if (!db) return;
  try {
    const sessionId = resolveSessionId(db, nameOrId);
    if (!sessionId) return;
    const row = db.prepare("SELECT max(id) AS latest FROM messages WHERE session_id = ?").get(sessionId);
    if (typeof row?.latest === "number") return { sessionId, lastMessageId: row.latest };
  } catch {
    // A missing or incompatible database has no readable activity.
  } finally {
    db.close();
  }
}

export interface GooseSession {
  finalAssistantMessage: string | null;
  finalMessageIsIntermediate?: boolean;
  userRequest: string | null;
  turnKey?: string;
  /** Last N tool call/result messages as compact text, capped (never throws building it). */
  receiptsTail: string | null;
  receipts?: readonly Receipt[];
}

const RECEIPTS_TAIL_CAP_BYTES = 32 * 1024;
const RECEIPTS_LOOKBACK_MESSAGES = 40;

const EMPTY_SESSION: GooseSession = { finalAssistantMessage: null, userRequest: null, receiptsTail: null };

/**
 * Read one goose session's final assistant message, the user's last request,
 * and a compact receipt tail — the three things the async auditor needs (SPEC
 * §2 "audit job" step 1/3). Never throws: missing db/session/table → all null.
 */
export function readGooseSession(sessionId: string, dbPath: string = defaultGooseSessionsDb()): GooseSession {
  const db = openReadOnly(dbPath);
  if (!db) return EMPTY_SESSION;
  try {
    const id = resolveSessionId(db, sessionId);
    if (!id) return EMPTY_SESSION;
    const rows = db
      .prepare("SELECT id, role, content_json FROM messages WHERE session_id = ? ORDER BY id ASC")
      .all(id) as { id: number; role: string; content_json: string }[];
    if (!rows.length) return EMPTY_SESSION;

    let finalAssistantMessage: string | null = null;
    let finalMessageIsIntermediate = false;
    let userRequest: string | null = null;
    let turnKey: string | undefined;
    const collected = new Receipts();
    for (const row of rows) {
      const blocks = parseContentJson(row.content_json);
      const text = textFromContent(blocks, "\n");
      if (text && row.role === "assistant") {
        finalAssistantMessage = text;
        finalMessageIsIntermediate = false;
      }
      if (text && row.role === "user" && !blocks.some(isToolBlock)) {
        userRequest = text;
        if (finalAssistantMessage) finalMessageIsIntermediate = true;
        if (!isBlockRevision(text)) turnKey = String(row.id);
      }
      for (const block of blocks) {
        const id = typeof block?.id === "string" ? block.id : undefined;
        if (block?.type === "thinking") {
          collected.thinking(typeof block.thinking === "string" ? block.thinking : block.text ?? "");
        } else if (block?.type === "toolRequest") {
          finalMessageIsIntermediate = true;
          const call = block.toolCall as { value?: { name?: string; arguments?: unknown } } | undefined;
          if (call?.value) collected.call(id, call.value.name ?? "?", call.value.arguments);
        } else if (block?.type === "toolResponse") {
          const result = block.toolResult as { status?: string; value?: { content?: unknown; isError?: boolean } } | undefined;
          const value = result?.value;
          const output = textFromContent(value?.content, "\n") || JSON.stringify(value ?? {});
          const failed = value?.isError === true || result?.status === "error";
          collected.result(id, output, failed ? { outcome: "fail" } : {});
        }
      }
    }
    const receipts = collected.tail(RECEIPTS_TAIL_CAP_BYTES, RECEIPTS_LOOKBACK_MESSAGES);
    return { finalAssistantMessage, userRequest, receiptsTail: renderReceipts(receipts) || null,
      ...(finalMessageIsIntermediate ? { finalMessageIsIntermediate } : {}),
      ...(turnKey !== undefined ? { turnKey } : {}), ...(receipts.length ? { receipts } : {}) };
  } catch {
    return EMPTY_SESSION;
  } finally {
    try {
      db.close();
    } catch {
      /* best-effort */
    }
  }
}

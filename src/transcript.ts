/** Decode Claude Code and Codex JSONL into one turn and its paired receipts. */
import { readFileSync, statSync } from "node:fs";
import { isBlockRevision, Receipts, renderReceipts, textFromContent, type TurnMaterial } from "./turn-material.js";

type RecordFields = Record<string, unknown>;

function fields(value: unknown): RecordFields {
  return value && typeof value === "object" ? value as RecordFields : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const RECEIPTS_TAIL_CAP_BYTES = Number(process.env.VS_RECEIPTS_CAP_KB ?? 64) * 1024;
const FULL_SCAN_CAP_BYTES = 5 * 1024 * 1024;

interface TranscriptOptions {
  receiptsCap?: number;
  fullScanCap?: number;
  conversationMessages?: number;
  conversationCap?: number;
}

export function readTranscriptTurn(path: string, options: TranscriptOptions = {}): TurnMaterial {
  const {
    receiptsCap = RECEIPTS_TAIL_CAP_BYTES,
    fullScanCap = FULL_SCAN_CAP_BYTES,
    conversationMessages = 12,
    conversationCap = 2 * 1024,
  } = options;
  const material: TurnMaterial = { finalMessage: "", userRequest: "" };
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch {
    return material;
  }

  const savedResults = raw.length <= fullScanCap ? [] as string[] : undefined;
  const receipts = new Receipts();
  const conversation: string[] = [];
  const addExchange = (role: string, text: string, turnKey: string): void => {
    if (role === "user") {
      material.userRequest = text;
      if (material.finalMessage) material.finalMessageIsIntermediate = true;
      if (text.trim() && !isBlockRevision(text)) material.turnKey = turnKey;
    } else if (role === "assistant") {
      material.finalMessage = text;
      delete material.finalMessageIsIntermediate;
    } else return;
    const compact = text.trim().replace(/\s+/g, " ");
    if (!compact) return;
    conversation.push(`${role === "user" ? "User" : "Agent"}: ${compact.length > 320 ? compact.slice(0, 320).trimEnd() + "…" : compact}`);
    if (conversation.length > conversationMessages) conversation.shift();
  };

  for (const [index, line] of raw.toString("utf8").split("\n").entries()) {
    if (!line.trim()) continue;
    let row: RecordFields;
    try {
      row = fields(JSON.parse(line));
    } catch {
      continue;
    }
    const turnKey = string(row.uuid) ?? JSON.stringify([path, row.timestamp, index]);
    const payload = fields(row.payload);
    if (row.type === "event_msg") {
      const text = string(payload.message);
      if (text !== undefined) {
        if (payload.type === "agent_message") addExchange("assistant", text, turnKey);
        if (payload.type === "user_message") addExchange("user", text, turnKey);
      }
      continue;
    }
    if (row.type === "response_item") {
      if (payload.type === "custom_tool_call" || payload.type === "function_call") {
        material.finalMessageIsIntermediate = true;
        let input = payload.input ?? payload.arguments;
        if (payload.type === "function_call" && typeof input === "string") {
          try { input = JSON.parse(input); } catch { /* Keep the raw invocation. */ }
        }
        receipts.call(string(payload.call_id), string(payload.name) ?? "?", input);
      }
      if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
        const output = textFromContent(payload.output);
        receipts.result(string(payload.call_id), output);
        if (output) savedResults?.push(output);
      }
      continue;
    }

    const msg = fields(row.message);
    const role = row.role ?? msg.role ?? row.type;
    const content = msg.content ?? row.content;
    const text = textFromContent(content);
    if (typeof role === "string" && text) addExchange(role, text, turnKey);
    if (!Array.isArray(content)) continue;
    for (const value of content) {
      const part = fields(value);
      if (part.type === "tool_use") {
        material.finalMessageIsIntermediate = true;
        receipts.call(string(part.id), string(part.name) ?? "?", part.input);
      } else if (part.type === "tool_result") {
        const output = textFromContent(part.content);
        receipts.result(string(part.tool_use_id), output || JSON.stringify(part.content ?? {}),
          part.is_error === true ? { outcome: "fail" } : {});
        if (output) savedResults?.push(output);
      } else if (part.type === "thinking") {
        receipts.thinking(string(part.thinking) ?? string(part.text) ?? "");
      }
    }
  }

  const tail = Buffer.from(conversation.join("\n"), "utf8");
  material.conversationTail = tail.subarray(Math.max(0, tail.length - conversationCap)).toString("utf8").replace(/^\uFFFD/, "");
  material.receipts = receipts.tail(receiptsCap);
  material.fullToolResults = savedResults;
  return material;
}

export function readLastAssistantMessage(path: string): string {
  return readTranscriptTurn(path).finalMessage;
}

export function readLastUserMessage(path: string): string {
  return readTranscriptTurn(path).userRequest;
}

export function readConversationTail(path: string, maxMessages = 12, capBytes = 2 * 1024): string {
  return readTranscriptTurn(path, { conversationMessages: maxMessages, conversationCap: capBytes }).conversationTail ?? "";
}

export function readReceiptsTail(path: string, capBytes = RECEIPTS_TAIL_CAP_BYTES): string {
  return renderReceipts(readTranscriptTurn(path, { receiptsCap: capBytes }).receipts ?? []);
}

/** Historical inspection projection. The audit uses the already decoded results. */
export function readFullSessionToolResults(path: string, capBytes = FULL_SCAN_CAP_BYTES): { text: string; bailed: boolean } {
  try {
    if (statSync(path).size > capBytes) return { text: "", bailed: true };
  } catch {
    return { text: "", bailed: false };
  }
  const turn = readTranscriptTurn(path, { fullScanCap: capBytes });
  return { text: turn.fullToolResults?.join("\n") ?? "", bailed: turn.fullToolResults === undefined };
}

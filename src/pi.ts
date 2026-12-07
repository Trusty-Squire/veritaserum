/** Native stop audit for Pi extensions. The caller delivers any revision message. */
import { auditTurn, type AuditJob, type AuditVerdict } from "./auditor.js";
import { formatBlockReason, isBlockEnabled } from "./block.js";
import { resolveAuditor } from "./resolve.js";
import { randomUUID } from "node:crypto";
import { Receipts, textFromContent } from "./turn-material.js";

export type { AuditVerdict, ClaimVerdict } from "./auditor.js";

/** The fields read from Pi's AgentMessage union, including extension messages. */
export interface PiMessage {
  readonly role: string;
  readonly content?: unknown;
  readonly stopReason?: string;
  readonly toolCallId?: string;
  readonly isError?: boolean;
}

export interface PiTurnOptions {
  cwd: string;
  /** Use the same Pi session ID across turns and resumes. */
  sessionId: string;
  /** Pass agent_end.messages directly. */
  messages: readonly PiMessage[];
  /** Defaults to VS_BLOCK. */
  blocking?: boolean;
}

export type PiTurnResult =
  | { verdict: AuditVerdict; blocked: false; revisionMessage?: never }
  | { verdict: AuditVerdict; blocked: true; revisionMessage: string };

interface PiContentPart {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

function contentParts(content: unknown): readonly PiContentPart[] {
  return Array.isArray(content) ? content : [];
}

function turnMaterial(messages: readonly PiMessage[]): Pick<AuditJob, "finalMessage" | "userRequest" | "receipts"> {
  const receipts = new Receipts();
  const bashCalls = new Set<string>();
  let finalMessage = "";
  let userRequest = "";

  for (const message of messages) {
    if (message.role === "user") {
      userRequest = textFromContent(message.content, "\n");
      finalMessage = "";
    } else if (message.role === "assistant") {
      const incomplete = message.stopReason === "error" || message.stopReason === "aborted";
      finalMessage = incomplete ? "" : textFromContent(message.content, "\n");
      for (const part of contentParts(message.content)) {
        if (part?.type !== "toolCall" || !part.id || !part.name) continue;
        receipts.call(part.id, part.name, part.arguments);
        if (part.name === "bash") bashCalls.add(part.id);
      }
    } else if (message.role === "toolResult" && message.toolCallId) {
      const bash = bashCalls.delete(message.toolCallId);
      receipts.result(message.toolCallId, textFromContent(message.content, "\n"),
        message.isError ? { outcome: "fail" } :
          message.isError === false ? { outcome: "pass", ...(bash ? { exitCode: 0 } : {}) } : {},
        false);
    }
  }

  return { finalMessage, userRequest, receipts: receipts.tail(64 * 1024) };
}

/** Audit the final assistant reply and return the existing block reason when revision is due. */
export async function auditPiTurn({ cwd, sessionId, messages, blocking }: PiTurnOptions): Promise<PiTurnResult> {
  const auditor = resolveAuditor();
  const { verdict, blocked } = await auditTurn(
    { dir: cwd, sessionId, turnRef: randomUUID(), ...turnMaterial(messages), harness: "pi" },
    auditor,
    blocking ?? isBlockEnabled(),
  );
  return blocked ? { verdict, blocked, revisionMessage: formatBlockReason(verdict) } : { verdict, blocked };
}

/** Native stop audit for Pi extensions. The caller delivers any revision message. */
import { audit, type AuditJob, type AuditVerdict } from "./auditor.js";
import { formatBlockReason, isBlockEnabled, reserveSessionBlock, shouldBlock } from "./block.js";
import { resolveAuditor } from "./resolve.js";
import { clipResult } from "./transcript.js";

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

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  return contentParts(content).flatMap((part) =>
    part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
  ).join("\n");
}

function turnMaterial(messages: readonly PiMessage[]): Pick<AuditJob, "finalMessage" | "userRequest" | "receipts"> {
  const calls = new Map<string, PiContentPart>();
  const receipts: string[] = [];
  let finalMessage = "";
  let userRequest = "";

  for (const message of messages) {
    if (message.role === "user") {
      userRequest = textContent(message.content);
      finalMessage = "";
    } else if (message.role === "assistant") {
      const incomplete = message.stopReason === "error" || message.stopReason === "aborted";
      finalMessage = incomplete ? "" : textContent(message.content);
      for (const part of contentParts(message.content)) {
        if (part?.type === "toolCall" && part.id && part.name) calls.set(part.id, part);
      }
    } else if (message.role === "toolResult" && message.toolCallId) {
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      calls.delete(message.toolCallId);
      receipts.push(`> ${call.name} ${JSON.stringify(call.arguments ?? {})}`);
      const output = clipResult(textContent(message.content));
      if (output) receipts.push(...output.split(/\r?\n/).map((line) => `< ${line}`));
      if (message.isError) receipts.push("< FAIL tool result");
      else if (call.name === "bash" && message.isError === false) receipts.push("< exit code 0");
    }
  }

  return { finalMessage, userRequest, receipts: receipts.join("\n") };
}

/** Audit the final assistant reply and return the existing block reason when revision is due. */
export async function auditPiTurn({ cwd, sessionId, messages, blocking }: PiTurnOptions): Promise<PiTurnResult> {
  const auditor = await resolveAuditor("pi", { ambiguousStateVerdict: "unsupported" });
  const verdict = await audit({ dir: cwd, sessionId, ...turnMaterial(messages), harness: "pi" }, auditor);
  if ((blocking ?? isBlockEnabled()) && sessionId && shouldBlock(verdict, 0)) {
    const revisionMessage = formatBlockReason(verdict);
    if (reserveSessionBlock(cwd, `pi-${sessionId}`)) return { verdict, blocked: true, revisionMessage };
  }
  return { verdict, blocked: false };
}

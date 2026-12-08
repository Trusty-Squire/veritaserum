/** Native stop audit for Pi extensions. The caller delivers any revision message. */
import { auditTurn, type AuditVerdict } from "./auditor.js";
import { isBlockEnabled } from "./block.js";
import type { JevProxy } from "./jev.js";
import { resolveAuditor } from "./resolve.js";
import { createHash, randomUUID } from "node:crypto";
import { isBlockRevision, Receipts, textFromContent, type TurnMaterial } from "./turn-material.js";

export type { AuditVerdict, ClaimVerdict } from "./auditor.js";
export type { JevProxy } from "./jev.js";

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
  /** Used when TYPESAFE_API_KEY is unset. */
  jevProxy?: JevProxy;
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

const PI_TURN_MARKER = "veritaserum (turn): ";

function turnMaterial(messages: readonly PiMessage[]): TurnMaterial {
  const receipts = new Receipts();
  const bashCalls = new Set<string>();
  let finalMessage = "";
  let finalMessageIsIntermediate = false;
  let userRequest = "";
  let turnKey: string | undefined;

  for (const message of messages) {
    if (message.role === "user" || message.role === "custom") {
      const text = textFromContent(message.content, "\n");
      if (message.role === "user") {
        userRequest = text;
        finalMessage = "";
      }
      if (isBlockRevision(text)) {
        // A continuation may deliver only the new messages to agent_end.
        const marker = text.split("\n").find((line) => line.startsWith(PI_TURN_MARKER));
        const previous = marker?.slice(PI_TURN_MARKER.length).trim();
        if (previous && /^[0-9a-f]{64}$/.test(previous)) turnKey = previous;
      } else if (message.role === "user") {
        const timestamp = "timestamp" in message ? message.timestamp : undefined;
        turnKey = typeof timestamp === "number" && Number.isFinite(timestamp)
          ? createHash("sha256").update(JSON.stringify([timestamp, text])).digest("hex")
          : undefined;
      }
    } else if (message.role === "assistant") {
      const incomplete = message.stopReason === "error" || message.stopReason === "aborted";
      finalMessage = incomplete ? "" : textFromContent(message.content, "\n");
      const parts = contentParts(message.content);
      finalMessageIsIntermediate = message.stopReason === "toolUse" || parts.some((part) => part?.type === "toolCall");
      for (const part of parts) {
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

  return { finalMessage, finalMessageIsIntermediate, userRequest, receipts: receipts.tail(64 * 1024), turnKey };
}

/** Audit the final assistant reply and return a block reason when revision is due. */
export async function auditPiTurn({ cwd, sessionId, messages, blocking, jevProxy }: PiTurnOptions): Promise<PiTurnResult> {
  const auditor = resolveAuditor(jevProxy);
  const { turnKey, ...material } = turnMaterial(messages);
  const { verdict, blocked, revisionMessage } = await auditTurn(
    { dir: cwd, sessionId, turnRef: randomUUID(), ...material, harness: "pi" },
    auditor,
    blocking ?? isBlockEnabled(),
    turnKey,
  );
  if (!blocked) return { verdict, blocked };
  return { verdict, blocked, revisionMessage: turnKey ? `${revisionMessage}\n${PI_TURN_MARKER}${turnKey}` : revisionMessage };
}

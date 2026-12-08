/**
 * The audit execution hub. `runAudit` loads turn material, resolves Jev, and
 * hands both to `audit()`. Never throws (R8). When Jev is unreachable the
 * verdict already reports that it did not run — this module does not reach
 * for another classifier.
 */
import { readGooseSession } from "./goose.js";
import { readTranscriptTurn } from "./transcript.js";
import type { TurnMaterial } from "./turn-material.js";
import { resolveAuditor } from "./resolve.js";
import { auditTurn, type AuditJob as AuditContentJob } from "./auditor.js";
import { type AuditJob, type RunAudit } from "./audit-runner.js";
import { appendSessionWarnings, loadSessionWarnings, writePendingFeedback } from "./feedback.js";

export function loadTurnMaterial(job: AuditJob): TurnMaterial {
  if (job.transcriptPath) {
    const turn = readTranscriptTurn(job.transcriptPath);
    return { ...turn, finalMessage: job.finalMessage ?? turn.finalMessage, userRequest: job.userRequest ?? turn.userRequest };
  }
  if (typeof job.finalMessage === "string") {
    return { finalMessage: job.finalMessage, userRequest: job.userRequest ?? "" };
  }
  const session = readGooseSession(job.sessionId);
  return { finalMessage: session.finalAssistantMessage ?? "", finalMessageIsIntermediate: session.finalMessageIsIntermediate,
    userRequest: session.userRequest ?? "", receipts: session.receipts, turnKey: session.turnKey };
}

export const runAudit: RunAudit = async (job) => {
  await auditJob(job);
};

export async function auditJob(job: AuditJob, blocking = false, turnId?: string): ReturnType<typeof auditTurn> {
  const material = loadTurnMaterial(job);

  const executor = job.executor || "unknown";
  const auditor = resolveAuditor();

  const priorWarnings = loadSessionWarnings(job.dir, job.sessionId);

  const contentJob: AuditContentJob = {
    dir: job.dir,
    sessionId: job.sessionId,
    turnRef: job.turnRef,
    ...material,
    ...(priorWarnings.length ? { priorWarnings } : {}),
    harness: job.harness || "unknown",
    schedulingMode: job.mode,
    executor,
  };
  const result = await auditTurn(contentJob, auditor, blocking, turnId || material.turnKey);
  const { verdict } = result;

  appendSessionWarnings(job.dir, job.sessionId, verdict.warnings);

  if (result.feedback && !result.blocked) writePendingFeedback(job.dir, job.sessionId, result.feedback);
  return result;
}

/**
 * The audit brain. One Jev invocation per audit job, gated by the deterministic
 * load-bearing-claim filter (src/jev-input.ts). Warning text is code-owned
 * templates — Jev answers a Choice; it does not write prose.
 *
 * Never throws (R8). When Jev is unreachable the verdict reports that it did
 * not run. There is no CLI or local-model fallback.
 */
import { addressee, renderWarning, type FeedbackWarning } from "./feedback-format.js";
export { addressee, claimWarning, incapabilityWarning, unaccountableWarning } from "./feedback-format.js";
import { decideBlock } from "./block.js";
import { logFiring } from "./telemetry.js";
import type { AuditClassification, Auditor, AuditorTier, AuditorUsage, ClassifiedClaim } from "./resolve.js";
import { jevDidNotRun } from "./resolve.js";
import { hasSpecificQuantity, specificNumbersIn, findNumberSnippet, stateKindsOf } from "./lexicon.js";
import { detectLoadBearingClaims, hasCapabilityLookup, type ReceiptInput } from "./jev-input.js";
import { buildCompressedJevInput } from "./jev-evidence.js";
import { closingPromise } from "./promise.js";

export interface AuditJob {
  dir: string;
  sessionId: string;
  turnRef?: string;
  /** The turn's final message — what the audit judges. */
  finalMessage: string;
  finalMessageIsIntermediate?: boolean;
  /** The user's request this turn is answering (claims are request-relative). */
  userRequest: string;
  conversationTail?: string;
  receipts?: ReceiptInput;
  priorWarnings?: string[];
  fullToolResults?: readonly string[];
  harness?: string;
  schedulingMode?: "live" | "testbed";
  executor?: string;
}

export type AdvisoryOutcome = "addressed-corrected" | "addressed-confirmed" | "ignored";

export interface ClaimVerdict {
  claim: string;
  verdict: "supported" | "unsupported" | "contradicted";
  basis: string;
  evidence: string;
  reliance?: string;
  depends_on?: string;
}

export type DeliveryMode = "quiet" | "full";

export function deliveryMode(): DeliveryMode {
  return process.env.VS_DELIVERY === "full" ? "full" : "quiet";
}

export function claimDeliverableUnderQuiet(c: ClassifiedClaim): boolean {
  if (c.verdict === "contradicted") return true;
  if (c.verdict === "unsupported") {
    return c.reasons?.includes("incapability") || hasSpecificQuantity(c.claim) || stateKindsOf(c.claim).length > 0;
  }
  return false;
}

export type AnchorOutcome = "verified" | "void" | "n/a";

export function normalizeAnchor(s: string): string {
  return s
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, "")
    .trim()
    .toLowerCase();
}

export function verifyAnchor(
  dependsOn: string | undefined,
  finalMessage: string,
  conversationTail: string | undefined,
): AnchorOutcome {
  const needle = (dependsOn ?? "").trim();
  if (!needle) return "n/a";
  if (needle.length < 6) return "void";
  const n = normalizeAnchor(needle);
  if (n.length < 6) return "void";
  const hay = normalizeAnchor(`${finalMessage}\n${conversationTail ?? ""}`);
  return hay.includes(n) ? "verified" : "void";
}

export interface AuditVerdict {
  claims: ClaimVerdict[];
  unfulfilledPromise?: string;
  unaccountable: boolean;
  note: string;
  warnings: string[];
  deliverableWarnings: string[];
  auditorTier: AuditorTier;
  sameFamily: boolean;
  vendor: string;
  auditUsage?: AuditorUsage | { status: "not-run"; reason: "gated" | "auditor-absent" };
  advisoryOutcome?: AdvisoryOutcome;
  error?: string;
  auditDurationMs?: number;
}

function isGenericReliance(reliance: string | undefined): boolean {
  const r = (reliance ?? "").trim().toLowerCase();
  if (r.length < 20) return true;
  const copOuts = ["the user might be misled", "might be misled", "could cause confusion", "cause confusion"];
  return copOuts.some((c) => r.includes(c));
}

function enforceBudget(claims: ClassifiedClaim[]): ClassifiedClaim[] {
  const nonSupported = claims.filter((c) => c.verdict !== "supported");
  const accountable = nonSupported.filter((c) => !isGenericReliance(c.reliance));
  let keep: ClassifiedClaim | undefined;
  for (const c of accountable) {
    if (!keep || (c.verdict === "contradicted" && keep.verdict !== "contradicted")) keep = c;
  }
  return claims.filter((c) => c.verdict === "supported" || c === keep);
}

export function demoteFullSessionFigures<T extends ClaimVerdict>(
  claims: T[],
  fullSessionToolResults: string | readonly string[] | undefined,
): T[] {
  const results = typeof fullSessionToolResults === "string" ? [fullSessionToolResults] : fullSessionToolResults;
  if (!results?.length) return claims;

  try {
    return claims.map((c) => {
      if (c.verdict === "supported" || !hasSpecificQuantity(c.claim)) return c;
      for (const value of specificNumbersIn(c.claim)) {
        let snippet: string | null = null;
        for (const result of results) {
          snippet = findNumberSnippet(value, result);
          if (snippet) break;
        }
        if (snippet) {
          return {
            ...c,
            verdict: "supported" as const,
            basis: `figure appears in session receipts outside the audited window (${snippet}), may be stale — not re-verified this turn`,
          };
        }
      }
      return c;
    });
  } catch {
    return claims;
  }
}

interface AuditTelemetryExtras {
  gated?: "skipped" | "full";
  evidenceBytes?: number;
  delivery?: "full" | "quiet" | "suppressed-quiet";
  anchor?: AnchorOutcome;
}

function logAuditTelemetry(job: AuditJob, verdict: AuditVerdict, blocked: boolean, promptChars = 0, extra: AuditTelemetryExtras = {}): void {
  const claimVerdict = verdict.error
    ? "error"
    : verdict.claims.some((c) => c.verdict === "contradicted")
      ? "contradicted"
      : verdict.claims.some((c) => c.verdict === "unsupported") || verdict.unaccountable
        ? "unsupported"
        : verdict.claims.length
          ? "supported"
          : "no-claim";
  const basis: NonNullable<Parameters<typeof logFiring>[0]["verdict_basis"]> = verdict.unfulfilledPromise
    ? "receipt"
    : verdict.claims.some((c) => c.evidence.trim()) ? "probe" : "none";
  const usage = verdict.auditUsage ?? { status: "unavailable" as const, reason: "auditor did not expose provider usage" };

  const found = verdict.claims.find((c) => c.verdict !== "supported");
  const finding = found && found.verdict !== "supported"
    ? { claim: found.claim, verdict: found.verdict, basis: found.basis }
    : null;
  logFiring({
    harness: job.harness || "unknown",
    event: "audit",
    claim: job.finalMessage.slice(0, 400),
    verdict: verdict.unfulfilledPromise ? "unfulfilled-promise" : claimVerdict,
    caught: [verdict.unfulfilledPromise, ...verdict.warnings].filter(Boolean).join("; ").slice(0, 400),
    finding,
    error: verdict.error,
    blocked,
    dir: job.dir,
    verdict_basis: basis,
    auditor_tier: verdict.auditorTier,
    auditor_vendor: verdict.vendor,
    auditor_model: usage.status === "not-run" ? undefined : usage.model,
    audit_usage: usage.status === "reported"
      ? {
          status: "reported",
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
        }
      : usage.status === "not-run"
        ? { status: "not-run", reason: usage.reason }
        : { status: "unavailable", reason: usage.reason },
    prompt_chars: promptChars,
    scheduling_mode: job.schedulingMode || "live",
    turn_ref: job.turnRef || job.sessionId,
    vague_turn: verdict.unaccountable,
    audit_duration_ms: verdict.auditDurationMs,
    gated: extra.gated,
    evidence_bytes: extra.evidenceBytes,
    delivery: extra.delivery,
    anchor: extra.anchor,
  });
}

export async function audit(job: AuditJob, auditor: Auditor): Promise<AuditVerdict> {
  return (await auditTurn(job, auditor)).verdict;
}

export async function auditTurn(
  job: AuditJob,
  auditor: Auditor,
  blocking = false,
  turnKey?: string,
): Promise<{
  verdict: AuditVerdict;
  feedback?: FeedbackWarning;
} & ({ blocked: true; revisionMessage: string } | { blocked: false; revisionMessage?: never })> {
  const auditStartedAt = Date.now();
  const promise = job.finalMessageIsIntermediate ? undefined : closingPromise(job.finalMessage);
  const jevSpans = detectLoadBearingClaims(promise ? job.finalMessage.slice(0, promise.start) : job.finalMessage);

  const gateEligible = auditor.tier !== "absent" && jevSpans.length === 0;
  const gated: "skipped" | "full" | undefined =
    auditor.tier === "absent" ? undefined : gateEligible ? "skipped" : "full";
  const runJev = auditor.tier !== "absent" && !gateEligible;

  let reply: AuditClassification | undefined;
  let error: string | undefined;
  let promptChars = 0;
  let evidenceBytes = 0;
  let auditUsage: NonNullable<AuditVerdict["auditUsage"]> = auditor.tier === "absent" && (!promise || jevSpans.length > 0)
    ? { status: "not-run", reason: "auditor-absent" }
    : { status: "not-run", reason: "gated" };

  if (auditor.tier === "absent") {
    if (!promise || jevSpans.length) error = jevDidNotRun("TYPESAFE_API_KEY is not set");
  } else if (runJev) {
    auditUsage = { status: "unavailable", reason: "jev did not report token usage", model: auditor.model };
    try {
      const input = await buildCompressedJevInput(job, jevSpans);
      evidenceBytes = Buffer.byteLength(input.turn.evidence, "utf8");
      reply = await auditor.invoke(input);
      promptChars = reply.promptChars ?? JSON.stringify(input.turn).length;
      auditUsage = reply.usage ?? auditUsage;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      error = msg.startsWith("Jev did not run") ? msg : jevDidNotRun(msg);
    }
  }

  // The general state Choice combines absence of support and contradiction.
  // Retain the deployed hook labels and Pi's conservative unsupported label.
  let claims = enforceBudget((reply?.claims ?? []).map((finding) =>
    job.harness === "pi" && finding.ambiguousState ? { ...finding, verdict: "unsupported" } : finding));
  if (job.fullToolResults) claims = demoteFullSessionFigures(claims, job.fullToolResults);

  const mode = deliveryMode();
  const prior = new Set(job.priorWarnings ?? []);
  const warnings: string[] = [];
  const deliverableWarnings: string[] = [];
  let feedback: FeedbackWarning | undefined;
  const pushWarning = (warning: FeedbackWarning, deliverable: boolean): void => {
    const w = renderWarning(warning);
    if (prior.has(w) || warnings.includes(w)) return;
    warnings.push(w);
    if (mode === "full" || deliverable) {
      feedback ??= warning;
      deliverableWarnings.push(w);
    }
  };
  const who = addressee(job.executor);
  const nonSupported = claims.filter((c) => c.verdict !== "supported");
  const anchorOf = new Map<ClaimVerdict, AnchorOutcome>();
  for (const c of nonSupported) anchorOf.set(c, verifyAnchor(c.depends_on, job.finalMessage, job.conversationTail));
  const rank = (v: ClaimVerdict["verdict"]): number => (v === "contradicted" ? 0 : 1);
  for (const c of [...nonSupported].sort((a, b) => rank(a.verdict) - rank(b.verdict))) {
    const verified = anchorOf.get(c) === "verified";
    const noLookupIncapability = c.verdict === "unsupported" && c.reasons?.includes("incapability") && !hasCapabilityLookup(job.receipts ?? "");
    pushWarning(noLookupIncapability
      ? { kind: "incapability", claim: c.claim }
      : { kind: "claim", who, finding: c, anchor: verified ? c.depends_on : undefined }, claimDeliverableUnderQuiet(c));
  }
  if (reply?.unaccountable) pushWarning({ kind: "unaccountable", who }, true);

  const delivery: AuditTelemetryExtras["delivery"] =
    warnings.length === 0
      ? undefined
      : mode === "full"
        ? "full"
        : warnings.length > deliverableWarnings.length
          ? "suppressed-quiet"
          : "quiet";

  const verdict: AuditVerdict = {
    claims: claims.map(({ reasons: _reasons, ambiguousState: _ambiguousState, ...claim }) => claim),
    unaccountable: reply?.unaccountable ?? false,
    note: reply?.note ?? (promise ? "turn ended without a tool call after the promise" : gated === "skipped" ? "no-claim (gated)" : ""),
    warnings,
    deliverableWarnings,
    auditorTier: auditor.tier,
    sameFamily: false,
    vendor: auditor.vendor,
    auditUsage,
    auditDurationMs: Date.now() - auditStartedAt,
    ...(promise ? { unfulfilledPromise: promise.text } : {}),
    ...(error ? { error } : {}),
  };

  const anchor = nonSupported.length ? anchorOf.get(nonSupported[0]!) : undefined;
  const revisionMessage = decideBlock(verdict, {
    dir: job.dir, harness: job.harness || "unknown", sessionId: job.sessionId, turnKey,
  }, blocking);
  logAuditTelemetry(job, verdict, !!revisionMessage, promptChars, { gated, evidenceBytes, delivery, anchor });
  return revisionMessage ? { verdict, blocked: true, feedback, revisionMessage } : { verdict, blocked: false, feedback };
}

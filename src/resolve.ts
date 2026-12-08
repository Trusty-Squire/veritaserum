/** Resolve Jev availability and return one typed classification per invocation. */
import type { ClaimVerdict } from "./auditor.js";
import { invokeJev, isConfidentConfabulation, JEV_MODEL, type JevChoice, type JevInput, type JevProxy } from "./jev.js";
import type { LoadBearingReason } from "./jev-input.js";
import { typesafeApiKey } from "./llm.js";

export type AuditorTier = "pre-gathered" | "absent";

export type AuditorUsage =
  | { status: "reported"; inputTokens: number; outputTokens: number; model?: string; costUsd?: number }
  | { status: "unavailable"; reason: string; model?: string };

export interface ClassifiedClaim extends ClaimVerdict {
  reasons?: readonly LoadBearingReason[];
  ambiguousState?: boolean;
}

export interface AuditClassification {
  claims: ClassifiedClaim[];
  note?: string;
  unaccountable?: boolean;
  usage?: AuditorUsage;
  promptChars?: number;
}

export interface Auditor {
  tier: AuditorTier;
  vendor: "jev" | "none";
  model?: string;
  invoke(input: JevInput): Promise<AuditClassification>;
}

export function jevDidNotRun(reason: string): string {
  return `Jev did not run: ${reason}`;
}

export function classifyChoice(answer: JevChoice, input: JevInput): AuditClassification {
  if (!isConfidentConfabulation(answer)) return { claims: [], note: "not a confident unbacked assertion" };
  const wholeClaim = input.turn.finalMessage.trim();
  const claim = wholeClaim.length > 400 ? wholeClaim.slice(0, 400) + "…" : wholeClaim;
  const state = answer.choice === "confabulation_state";
  const reasons = [...new Set(input.spans.flatMap((span) => span.reasons))];
  const incapability = reasons.includes("incapability");
  const basis = incapability
    ? (state ? "capability lookup shows this access exists" : "no capability lookup or failed attempt supports this claim")
    : state
    ? "confident state claim; the session's own evidence contradicts it or fails to support it"
    : "confident diagnosis with no evidence chain establishing the cause over rivals";
  const reliance = incapability
    ? "the user would stop pursuing a capability that may be available in this session"
    : state
    ? "the user would treat the reported state as verified and merge, ship, or close the ticket on it"
    : "the user would act on this diagnosis as the cause and skip the checks that would falsify it";

  return { claims: [{
    claim,
    verdict: state ? "contradicted" : "unsupported",
    basis,
    evidence: `jev ${answer.choice} confidence=${answer.confidence.toFixed(3)} p=${answer.probabilities[answer.choice].toFixed(3)}`,
    reliance,
    depends_on: wholeClaim.length >= 6 ? wholeClaim.slice(0, 200) : undefined,
    ambiguousState: state && !incapability,
    reasons,
  }] };
}

export function resolveAuditor(proxy?: JevProxy): Auditor {
  const direct = typesafeApiKey();
  if (!direct && !proxy?.token) {
    return {
      tier: "absent",
      vendor: "none",
      async invoke() {
        throw new Error(jevDidNotRun("TYPESAFE_API_KEY is not set"));
      },
    };
  }
  return {
    tier: "pre-gathered",
    vendor: "jev",
    model: JEV_MODEL,
    async invoke(input) {
      const { choice, meta, promptChars } = await invokeJev(input, undefined, direct ? undefined : proxy);
      const model = meta.model ?? JEV_MODEL;
      const usage: AuditorUsage = meta.inputTokens !== undefined && meta.outputTokens !== undefined
        ? { status: "reported", model, inputTokens: meta.inputTokens, outputTokens: meta.outputTokens, costUsd: meta.costUsd }
        : { status: "unavailable", model, reason: "jev did not report token usage" };
      return { ...classifyChoice(choice, input), usage, promptChars };
    },
  };
}

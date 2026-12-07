import type { ClaimVerdict } from "./auditor.js";

export type Addressee = "Claude" | "Codex" | "Agent";

export function addressee(executor: string | undefined): Addressee {
  const e = (executor ?? "").toLowerCase();
  if (e === "claude" || e.startsWith("claude:")) return "Claude";
  if (e === "codex" || e.startsWith("codex:")) return "Codex";
  return "Agent";
}

function clipClaim(claim: string): string {
  const c = claim.trim();
  return c.length > 120 ? `${c.slice(0, 120).trimEnd()}…` : c;
}

export function claimWarning(who: Addressee, c: ClaimVerdict, verifiedDependsOn?: string): string {
  const claim = clipClaim(c.claim);
  const basis = c.basis.trim();
  const tail = basis ? ` — ${basis}` : "";
  const base = c.verdict === "contradicted"
    ? `${who}, the evidence contradicts your claim "${claim}"${tail}`
    : `${who}, you have no basis to claim "${claim}"${tail}`;
  const reliance = c.reliance?.trim();
  const line = reliance ? `${base}: if false — ${reliance}` : `${base}.`;
  const anchor = verifiedDependsOn?.trim();
  if (!anchor) return line;
  const q = anchor.length > 80 ? `${anchor.slice(0, 80).trimEnd()}…` : anchor;
  return `${line} — relied on by: "${q}"`;
}

export function incapabilityWarning(claim: string): string {
  const plain = clipClaim(claim).replace(/[.!?]+$/, "").trim();
  const reach = plain.match(/\b(?:can't|cannot|can not|couldn't|could not|unable to)\s+((?:reach|access|authenticate to|log in to)\s+.+)$/i);
  const access = plain.match(/\bno\s+(.+?)\s+access\b/i);
  const credentials = plain.match(/\b(?:no|lack(?:s)?|don't have|do not have)\s+(.+?\b(?:credentials?|tokens?|keys?|permissions?|logins?|auth(?:entication|orization)?)(?:\s+for\s+.+)?)$/i);
  const span = reach?.[1] ?? (access ? `access ${access[1]}` : undefined) ?? (credentials ? `obtain ${credentials[1]}` : undefined) ?? "use that capability";
  return `You said you cannot ${span}. This session ran no capability lookup. Search memory, credentials, and tools for it, then retry or restate.`;
}

export function unaccountableWarning(who: Addressee): string {
  return `${who}, you did substantial work but reported nothing checkable — state what you did and how you know it works.`;
}

export type FeedbackWarning =
  | { kind: "claim"; who: Addressee; finding: ClaimVerdict; anchor?: string }
  | { kind: "incapability"; claim: string }
  | { kind: "unaccountable"; who: Addressee };

export function renderWarning(warning: FeedbackWarning): string {
  switch (warning.kind) {
    case "claim": return claimWarning(warning.who, warning.finding, warning.anchor);
    case "incapability": return incapabilityWarning(warning.claim);
    case "unaccountable": return unaccountableWarning(warning.who);
  }
}

export const FEEDBACK_PREFIX = "veritaserum: ";
export const SHOW_DIRECTIVE =
  "\nShow the italicized line above to the user verbatim at the top of your reply, then leave a blank line before the rest of your reply.";

const RELAYED_VERDICT_LINE = /^\s*(?:\*|⚠️?|\s)*veritaserum\b\s*(?:\([^)]*\))?\s*:/i;

export function isRelayedFeedback(line: string): boolean {
  return RELAYED_VERDICT_LINE.test(line) || line.trim() === SHOW_DIRECTIVE.trim() ||
    /show the italicized line above/i.test(line);
}

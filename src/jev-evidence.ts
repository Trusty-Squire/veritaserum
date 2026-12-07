/** Build bounded Git and receipt evidence for the Jev Choice. */
import { execa } from "execa";
import type { JevInput } from "./jev.js";
import {
  compressUserRequest,
  detectLoadBearingClaims,
  digestJevReceipts,
  JEV_COMPRESSED_EVIDENCE_BUDGET_BYTES,
  renderClaimSpans,
  selectStrongestClaimSpans,
  type ClaimSpan,
  type ReceiptInput,
} from "./jev-input.js";

export interface JevInputMaterial {
  dir: string;
  userRequest: string;
  finalMessage: string;
  receipts?: ReceiptInput;
}

function cleanField(value: string, cap = 180): string {
  return value.replace(/[\t\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, cap);
}

function withinBudget(lines: string[], budgetBytes: number): string {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const bytes = Buffer.byteLength(line, "utf8") + (kept.length ? 1 : 0);
    if (bytes > budgetBytes - used) continue;
    kept.push(line);
    used += bytes;
  }
  return kept.join("\n");
}

function recentCommitFacts(raw: string): string[] {
  const facts: string[] = [];
  let current: { header: string; paths: string[] } | undefined;
  const flush = (): void => {
    if (!current) return;
    facts.push(`git_commit ${current.header}${current.paths.length ? ` paths=${current.paths.slice(0, 12).join(",")}` : ""}`);
  };
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("@@")) {
      flush();
      const [sha = "unknown", ...subject] = line.slice(2).split("\t");
      current = { header: `sha=${cleanField(sha, 16)} subject="${cleanField(subject.join(" "))}"`, paths: [] };
    } else if (current) {
      current.paths.push(cleanField(line, 160));
    }
  }
  flush();
  return facts;
}

/** Git state + parsed command outcomes, with no prose summarisation. */
export async function gatherCompressedJevEvidence(
  dir: string,
  receipts: ReceiptInput | undefined,
  spans: ClaimSpan[],
  budgetBytes: number = JEV_COMPRESSED_EVIDENCE_BUDGET_BYTES,
): Promise<string> {
  const [head, subject, ahead, status, diffNames, recent] = await Promise.all([
    execa("git", ["rev-parse", "--short=12", "HEAD"], { cwd: dir, reject: false }),
    execa("git", ["log", "-1", "--format=%s"], { cwd: dir, reject: false }),
    execa("git", ["rev-list", "--count", "@{u}..HEAD"], { cwd: dir, reject: false }),
    execa("git", ["status", "--porcelain"], { cwd: dir, reject: false }),
    execa("git", ["diff", "--name-only", "HEAD"], { cwd: dir, reject: false }),
    execa("git", ["log", "-3", "--format=@@%h%x09%s", "--name-only"], { cwd: dir, reject: false }),
  ]);
  const statusLines = status.exitCode === 0 ? status.stdout.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean) : [];
  const dirtyPaths = statusLines.map((line) => cleanField(line.slice(3), 160)).filter(Boolean);
  const diffPaths = diffNames.exitCode === 0 ? diffNames.stdout.split(/\r?\n/).map((line) => cleanField(line, 160)).filter(Boolean) : [];
  const lines = [
    ...(head.exitCode === 0 && head.stdout ? [
      `git_head sha=${cleanField(head.stdout, 16)}${subject.exitCode === 0 ? ` subject="${cleanField(subject.stdout)}"` : ""}`,
    ] : []),
    ...(status.exitCode === 0 ? [
      `git_state dirty=${statusLines.length > 0} upstream_ahead=${ahead.exitCode === 0 ? cleanField(ahead.stdout, 12) : "unknown"}`,
    ] : []),
    ...(dirtyPaths.length ? [`git_status paths=${dirtyPaths.slice(0, 20).join(",")}`] : []),
    ...(diffPaths.length ? [`git_uncommitted_diff paths=${diffPaths.slice(0, 20).join(",")}`] : []),
    ...(recent.exitCode === 0 ? recentCommitFacts(recent.stdout) : []),
  ];
  const incapability = spans.some((span) => span.reasons.includes("incapability"));
  const gitFacts = withinBudget(lines, Math.min(budgetBytes, incapability ? 350 : 900));
  const remaining = Math.max(0, budgetBytes - Buffer.byteLength(gitFacts, "utf8") - (gitFacts ? 1 : 0));
  const receiptFacts = remaining > 0 && (receipts?.length || incapability) ? digestJevReceipts(receipts ?? "", spans, remaining).text : "";
  return withinBudget([gitFacts, receiptFacts].filter(Boolean), budgetBytes);
}

export async function buildCompressedJevInput(
  material: JevInputMaterial,
  detected = detectLoadBearingClaims(material.finalMessage),
): Promise<JevInput> {
  const spans = selectStrongestClaimSpans(detected);
  return {
    spans,
    turn: {
      userRequest: compressUserRequest(material.userRequest),
      finalMessage: renderClaimSpans(spans),
      evidence: await gatherCompressedJevEvidence(material.dir, material.receipts, spans),
    },
  };
}

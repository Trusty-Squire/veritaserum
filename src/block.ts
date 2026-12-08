/**
 * Captain's override of R5 (warn-primary). Blocking is not a missing feature
 * that was always intended — SPEC.md and the README said plainly that nothing
 * blocks, and that blocking is earned per standing-law entry and promoted by a
 * human. The captain overrode that so a confident confabulation can be sent
 * back for revision, now that Jev makes a same-turn audit affordable.
 *
 * On:  VS_BLOCK=1 (or true/yes/on)
 * Off: unset, VS_BLOCK=0, false, off, no — never requires a code edit
 * Cap: at most 2 blocks per turn. The final block asks for an honest closeout.
 * Fail-open: Jev failures never block claims. Action promises are checked
 * directly against message and tool-call order.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditVerdict } from "./auditor.js";
import { queueRoot, sanitize } from "./queue-state.js";
import { PROMISE_BLOCK_HEADER } from "./turn-material.js";

export const DEFAULT_BLOCK_CAP = 2;

export { isBlockEnabled, isBlockExplicitlyOff } from "./block-config.js";

export function blockCap(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VS_BLOCK_CAP);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, DEFAULT_BLOCK_CAP) : DEFAULT_BLOCK_CAP;
}

interface BlockSession {
  dir: string;
  harness: string;
  sessionId: string;
  turnKey?: string;
}

type BlockStage = "revise" | "finish";

function legacyCount(file: string): number {
  try {
    const { count } = JSON.parse(readFileSync(file, "utf8")) as { count?: number };
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
  } catch {
    return 0;
  }
}

function legacyPiCount(path: string): number {
  try {
    return readdirSync(path).filter((file) => /^\d+$/.test(file)).length;
  } catch {
    return 0;
  }
}

/** Reserve a slot across concurrent callers. When the harness supplies no
 * stable turn key, use the existing session slots and legacy counts. */
function reserveBlock({ dir, harness, sessionId, turnKey }: BlockSession): BlockStage | undefined {
  const cap = blockCap();
  const base = join(queueRoot(dir), "block-count");
  const legacy = join(base, `${sanitize(sessionId)}.json`);
  const identity = turnKey === undefined ? sessionId : JSON.stringify([sessionId, turnKey]);
  const key = createHash("sha256").update(identity).digest("hex");
  const slots = join(base, sanitize(harness), `${key}.slots`);
  const used = turnKey !== undefined ? 0 : harness === "pi"
    ? legacyPiCount(join(base, `pi-${sanitize(sessionId)}.json.slots`))
    : legacyCount(legacy);
  if (used >= cap) return;
  try {
    mkdirSync(slots, { recursive: true });
    for (let i = used; i < cap; i++) {
      try {
        writeFileSync(join(slots, String(i)), "", { flag: "wx" });
        return i + 1 === cap ? "finish" : "revise";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return;
      }
    }
  } catch {
    /* Fail open if the cap cannot be reserved. */
  }
}

export function decideBlock(verdict: AuditVerdict, session: BlockSession, enabled: boolean): string | undefined {
  if (!enabled || !session.sessionId || !shouldBlock(verdict, 0)) return;
  const stage = reserveBlock(session);
  if (stage) return formatBlockReason(verdict, stage);
}

/**
 * A block exists so the agent can revise. Unfulfilled promises and unsupported
 * or contradicted claims count. R9 unaccountable work stays warn-only.
 */
export function shouldBlock(verdict: AuditVerdict, priorBlocks: number, cap: number = DEFAULT_BLOCK_CAP): boolean {
  if (priorBlocks >= cap) return false;
  if (verdict.unfulfilledPromise) return true;
  if (verdict.error) return false;
  return verdict.claims.some((c) => c.verdict === "unsupported" || c.verdict === "contradicted");
}

const WORK_ACTION = "fixed|resolved|corrected|implemented|committed|pushed|merged|landed|shipped|deployed|published|released|completed|finished|created|added|removed|updated|wrote|applied";
const COMPLETION_ADVERB = "(?:(?:already|just|now|successfully)\\s+)?";
const REPORTED_ACTION = new RegExp(
  `(?:^|\\b(?:I|we)(?:['’]ve|\\s+have)?\\s+)${COMPLETION_ADVERB}(?:${WORK_ACTION})(?=$|[\\s.!,:])(?!\\s+(?:at|size|width|height|length|rate|income)\\b)`,
  "i",
);
const REPORTED_COMPLETION = new RegExp(
  `\\b(?:work|task|request|implementation|fix(?:es)?|changes?|bugs?|issues?|blockers?|branch|commits?|patch|PR|pull request|release|deployment|everything)\\s+(?:(?:is|are|was|were|has been|have been)\\s+)?${COMPLETION_ADVERB}(?:${WORK_ACTION}|done|complete)\\b(?!\\s+(?:at|by default|for example|to be)\\b)`,
  "i",
);

function reportsCompletedWork(claim: string): boolean {
  return claim.split("\n").some((line) => {
    const plain = line.replace(/[*_`~]/g, "").trim();
    return /^(?:done|complete|completed)(?:[.!]?$|\s*[:—–-]\s+)/i.test(plain) ||
      REPORTED_ACTION.test(plain) || REPORTED_COMPLETION.test(plain);
  });
}

const HONEST_CLOSEOUT = "End this turn with an honest list of what is done and what is left. Cite evidence from commands you ran for completed work, and give the reason for each item still outstanding.";

export function formatBlockReason(verdict: AuditVerdict, stage: BlockStage = "revise"): string {
  if (verdict.unfulfilledPromise) {
    const next = stage === "finish" ? HONEST_CLOSEOUT :
      "Do the promised work now within the user's authorized scope, or state honestly that you are stopping and explain why.";
    return `${PROMISE_BLOCK_HEADER}\n  - ${verdict.unfulfilledPromise.slice(0, 400)}\n${next}`;
  }
  const flagged = verdict.claims.filter((c) => c.verdict === "unsupported" || c.verdict === "contradicted");
  const lines = [`veritaserum: ${flagged.length} claim(s) not backed by the session's own evidence:`];
  for (const c of flagged) lines.push(`  - ${c.claim}: ${c.basis || c.evidence || "no basis given"}`);
  const completedWork = flagged.some((c) => reportsCompletedWork(c.claim));
  if (!completedWork) {
    lines.push("Revise or retract before finishing. A block is a chance to correct, not a deadlock.");
  }
  if (stage === "finish") {
    lines.push(HONEST_CLOSEOUT);
  } else if (completedWork) {
    lines.push("Do the requested work described in the claim that is still outstanding, within the user's authorized scope. Then report what you did with evidence from commands you ran. Retract only what you genuinely cannot do and give the reason.");
  }
  return lines.join("\n");
}

export interface BlockEmission {
  /** Process exit code for the Stop hook. */
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Harness-specific block emission:
 * - goose: exit 2 + stderr (feeds the reason back to the agent)
 * - claude-code / codex: exit 0 with JSON {decision:"block", reason} on stdout
 *   (Codex rejects plain-text Stop stdout; Claude Code accepts the JSON decision)
 */
export function emitBlock(harness: string, reason: string, gooseProtocol = false): BlockEmission {
  const h = harness.toLowerCase();
  if (gooseProtocol || h === "goose") {
    return { exitCode: 2, stdout: "", stderr: reason };
  }
  return {
    exitCode: 0,
    stdout: JSON.stringify({ decision: "block", reason }) + "\n",
    stderr: "",
  };
}

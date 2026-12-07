/**
 * Captain's override of R5 (warn-primary). Blocking is not a missing feature
 * that was always intended — SPEC.md and the README said plainly that nothing
 * blocks, and that blocking is earned per standing-law entry and promoted by a
 * human. The captain overrode that so a confident confabulation can be sent
 * back for revision, now that Jev makes a same-turn audit affordable.
 *
 * On:  VS_BLOCK=1 (or true/yes/on)
 * Off: unset, VS_BLOCK=0, false, off, no — never requires a code edit
 * Cap: 2 blocks per session (VS_BLOCK_CAP overrides). After the cap, the turn
 *      finishes — never a deadlock.
 * Fail-open: only a positive, confident finding blocks. Outage, missing key,
 * malformed reply, timeout, or auditor_absent never block.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditVerdict } from "./auditor.js";
import { queueRoot, sanitize } from "./queue-state.js";

export const DEFAULT_BLOCK_CAP = 2;

export { isBlockEnabled, isBlockExplicitlyOff } from "./block-config.js";

export function blockCap(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VS_BLOCK_CAP);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_BLOCK_CAP;
}

interface BlockSession {
  dir: string;
  harness: string;
  sessionId: string;
}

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

/** Reserve a slot across concurrent hook and native callers. The original
 * Pi slots and hook JSON counts remain valid for sessions that span upgrades. */
function reserveSessionBlock({ dir, harness, sessionId }: BlockSession): boolean {
  const cap = blockCap();
  const base = join(queueRoot(dir), "block-count");
  const legacy = join(base, `${sanitize(sessionId)}.json`);
  const key = createHash("sha256").update(sessionId).digest("hex");
  const slots = join(base, sanitize(harness), `${key}.slots`);
  const used = harness === "pi" ? legacyPiCount(join(base, `pi-${sanitize(sessionId)}.json.slots`)) : legacyCount(legacy);
  if (used >= cap) return false;
  try {
    mkdirSync(slots, { recursive: true });
    for (let i = used; i < cap; i++) {
      try {
        writeFileSync(join(slots, String(i)), "", { flag: "wx" });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      }
    }
  } catch {
    /* Fail open if the cap cannot be reserved. */
  }
  return false;
}

export function decideBlock(verdict: AuditVerdict, session: BlockSession, enabled: boolean): boolean {
  return enabled && !!session.sessionId && shouldBlock(verdict, 0) && reserveSessionBlock(session);
}

/**
 * A block exists so the agent can revise. Only unsupported/contradicted claims
 * count — R9 unaccountable work stays warn-only (low sensitivity; the captain
 * named two classes, not vagueness).
 */
export function shouldBlock(verdict: AuditVerdict, priorBlocks: number, cap: number = DEFAULT_BLOCK_CAP): boolean {
  if (priorBlocks >= cap) return false;
  if (verdict.error) return false;
  return verdict.claims.some((c) => c.verdict === "unsupported" || c.verdict === "contradicted");
}

export function formatBlockReason(verdict: AuditVerdict): string {
  const flagged = verdict.claims.filter((c) => c.verdict === "unsupported" || c.verdict === "contradicted");
  const lines = [`veritaserum: ${flagged.length} claim(s) not backed by the session's own evidence:`];
  for (const c of flagged) lines.push(`  - ${c.claim}: ${c.basis || c.evidence || "no basis given"}`);
  lines.push("Revise or retract before finishing. A block is a chance to correct, not a deadlock.");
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

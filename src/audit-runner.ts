/**
 * Async audit dispatch (SPEC.md §2 "audit scheduling", §6.3): a single,
 * lockfile-serialized runner per repo drains a job queue. The actual audit is a
 * caller-injected function (`RunAudit`) — this module is only the dispatcher;
 * another surface (the auditor) supplies the real work.
 *
 * LIVE mode supersedes: a fresher turn-end for the same session makes an
 * older, not-yet-started job for that session noise (SPEC §2) — it's dropped,
 * never run. TESTBED mode drains every job, in enqueue order (§6.6 needs every
 * turn audited). Crash safety: the lock is released on exit or error, a job
 * that throws is moved to dead/ with its error, and the entry point (runQueue)
 * NEVER throws — any internal error becomes an R8 telemetry error event.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logFiring } from "./telemetry.js";

import { acquireQueue, isAlive } from "./queue-lock.js";
import { isJobFile, queueJob, queueRoot, type AuditJob } from "./queue-state.js";

export { queueJob, queueRoot, repoKey, type AuditJob } from "./queue-state.js";
export type RunAudit = (job: AuditJob) => Promise<void>;

interface QueuedJob {
  file: string;
  job?: AuditJob;
  error?: unknown;
}

// --- locations -----------------------------------------------------------------

function deadDir(qdir: string): string {
  return join(qdir, "dead");
}

// --- drain -----------------------------------------------------------------------

function pendingFiles(qdir: string): string[] {
  return readdirSync(qdir).filter(isJobFile).sort();
}

function listPending(qdir: string): QueuedJob[] {
  return pendingFiles(qdir).flatMap<QueuedJob>((name) => {
    const file = join(qdir, name);
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      if (fsErrorCode(err) === "ENOENT") return [];
      throw err;
    }
    try {
      const job = JSON.parse(raw) as AuditJob | null;
      if (typeof job?.dir !== "string" || typeof job.sessionId !== "string" ||
          typeof job.turnRef !== "string" || (job.mode !== "testbed" && job.mode !== "live")) {
        throw new Error("Invalid audit job");
      }
      return [{ file, job }];
    } catch (error) {
      return [{ file, error }];
    }
  });
}

const CLAIM_RETRY_BACKOFF_MS = [25, 50, 100] as const;
const RETRYABLE_FS_CODES = new Set(["EACCES", "EPERM", "EBUSY", "ENOTEMPTY", "EMFILE", "ENFILE"]);

function fsErrorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err ? String((err as NodeJS.ErrnoException).code ?? "") : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryFilesystemClaim(op: () => void, label: string): Promise<boolean> {
  let lastErr: unknown;
  let attempts = 0;
  for (let attempt = 0; attempt < CLAIM_RETRY_BACKOFF_MS.length + 1; attempt++) {
    attempts = attempt + 1;
    try {
      op();
      return true;
    } catch (err) {
      const code = fsErrorCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      lastErr = err;
      if (!code || !RETRYABLE_FS_CODES.has(code) || attempt === CLAIM_RETRY_BACKOFF_MS.length) break;
      await sleep(CLAIM_RETRY_BACKOFF_MS[attempt]!);
    }
  }
  throw new Error(`${label} stalled after ${attempts} attempt(s): ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

/** Move an errored job to dead/ with its error message alongside — never deleted. */
async function moveToDead(qdir: string, file: string, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  const base = file.slice(qdir.length + 1).replace(/\.claimed-\d+$/, "");
  const target = join(deadDir(qdir), base);
  // Record the error before moving the only job copy. On failure the claim
  // remains available for crash recovery.
  const recorded = await retryFilesystemClaim(() => writeFileSync(`${target}.error.txt`, message, "utf8"), "recording job failure");
  if (!recorded) throw new Error(`Could not record failure for ${base}: ${message}`);
  await retryFilesystemClaim(() => renameSync(file, target), "moving failed job");
  logFiring({
    harness: "audit-runner",
    event: "verify",
    claim: `audit job ${base}`,
    verdict: "error",
    caught: "",
    error: message,
    blocked: false,
    dir: qdir,
  });
}

/** LIVE mode: dropped (never run) if a newer pending job shares its sessionId. */
function isSuperseded(job: AuditJob, rest: QueuedJob[]): boolean {
  return job.mode === "live" && rest.some((q) => q.job?.sessionId === job.sessionId);
}

/** A job claimed by a runner that died mid-audit must not be lost: rename it
 *  back into the queue so the next drain retries it. */
function reclaimOrphanedClaims(qdir: string): void {
  let names: string[];
  try {
    names = readdirSync(qdir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = name.match(/^(.+\.json)\.claimed-(\d+)$/);
    if (!m || isAlive(Number(m[2]))) continue;
    try {
      renameSync(join(qdir, name), join(qdir, m[1]!));
    } catch {
      /* another runner reclaimed it first */
    }
  }
}

async function drain(qdir: string, runAudit: RunAudit): Promise<void> {
  reclaimOrphanedClaims(qdir);
  for (;;) {
    const pending = listPending(qdir);
    const head = pending[0];
    if (!head) return;
    const label = head.job ? `${head.job.sessionId}/${head.job.turnRef}` : head.file;
    if (head.job && isSuperseded(head.job, pending.slice(1))) {
      await retryFilesystemClaim(
        () => rmSync(head.file, { force: true }),
        `superseded job removal for ${label}`,
      );
      continue;
    }
    const claimed = `${head.file}.claimed-${process.pid}`;
    const claimAcquired = await retryFilesystemClaim(
      () => renameSync(head.file, claimed),
      `claiming queued job ${label}`,
    );
    if (!claimAcquired) continue;
    try {
      if (!head.job) throw head.error;
      await runAudit(head.job);
    } catch (err) {
      await moveToDead(qdir, claimed, err);
      continue;
    }
    await retryFilesystemClaim(() => rmSync(claimed, { force: true }), `removing audited job ${label}`);
  }
}

/**
 * Drain this repo's queue. NEVER throws (R8): any internal error is swallowed
 * and recorded as telemetry so a broken dispatcher never stalls the executor.
 */
export async function runQueue(dir: string, runAudit: RunAudit): Promise<void> {
  const qdir = queueRoot(dir);
  try {
    mkdirSync(qdir, { recursive: true });
    mkdirSync(deadDir(qdir), { recursive: true });
    do {
      const release = acquireQueue(qdir);
      if (!release) return;
      try {
        await drain(qdir, runAudit);
      } finally {
        release();
      }
      // A publisher that saw our lock relies on this post-release check.
      // A publisher after the check instead sees no owner and signals itself.
    } while (pendingFiles(qdir).length);
  } catch (err) {
    logFiring({
      harness: "audit-runner",
      event: "verify",
      claim: "runQueue",
      verdict: "error",
      caught: "",
      error: err instanceof Error ? err.message : String(err),
      blocked: false,
      dir,
    });
  }
}

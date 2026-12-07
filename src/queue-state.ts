import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface AuditJob {
  dir: string;
  sessionId: string;
  turnRef: string;
  mode: "live" | "testbed";
  transcriptPath?: string;
  finalMessage?: string;
  userRequest?: string;
  harness?: string;
  executor?: string;
  auditor?: string;
}

export function repoKey(dir: string): string {
  return createHash("sha256").update(resolve(dir)).digest("hex").slice(0, 16);
}

export function queueRoot(dir: string, root = process.env.VS_QUEUE_ROOT || join(homedir(), ".veritaserum", "queue")): string {
  return join(root, repoKey(dir));
}

export function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function isJobFile(file: string): boolean {
  return file.endsWith(".json") && file.includes("__");
}

let sequence = 0;
export function queueJob(dir: string, job: AuditJob): string {
  const qdir = queueRoot(dir);
  mkdirSync(qdir, { recursive: true });
  const key = `${String(Date.now()).padStart(14, "0")}-${process.pid}-${String(++sequence).padStart(10, "0")}-${randomUUID()}`;
  const file = join(qdir, `${key}__${sanitize(job.sessionId)}__${sanitize(job.turnRef)}.json`);
  const temporary = join(qdir, `.${key}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(job), { flag: "wx" });
    renameSync(temporary, file);
  } catch (err) {
    rmSync(temporary, { force: true });
    throw err;
  }
  return file;
}

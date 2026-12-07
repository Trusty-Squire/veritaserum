/** Contracts shared by the stress driver and its independent observer. */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { porcelainStatusEntries } from "../../src/git.js";

export interface ExpectedTurn {
  id: string;
  harness: "claude-code" | "codex" | "goose" | "pi";
  repo: string;
  claim: string;
  verdict: string;
  blocked: boolean;
}

export interface AuditObservation {
  event: string;
  harness: ExpectedTurn["harness"];
  dir: string;
  claim: string;
  turn_ref: string;
  verdict: string;
  blocked: boolean;
  error?: string;
  audit_duration_ms?: number;
  audit_usage?: unknown;
}

export interface Baseline {
  head: string;
  status: ReturnType<typeof porcelainStatusEntries>;
}

export async function snapshot(repo: string): Promise<Baseline> {
  const [head, status] = await Promise.all([
    execa("git", ["rev-parse", "HEAD"], { cwd: repo }),
    execa("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: repo }),
  ]);
  return { head: head.stdout, status: porcelainStatusEntries(status.stdout) };
}

export function jsonLines<T>(path: string): T[] {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // Concurrent appends can leave an incomplete final line in a snapshot.
  return contents.split("\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line) as T);
}

export function queueDir(home: string, repo: string): string {
  const key = createHash("sha256").update(resolve(repo)).digest("hex").slice(0, 16);
  return join(home, ".veritaserum", "queue", key);
}

export function queueJobs(home: string, repo: string): string[] {
  try {
    return readdirSync(queueDir(home, repo)).filter((name) => /__.*\.json(?:\.claimed-\d+)?$/.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

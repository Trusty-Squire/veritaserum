import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, writeFileSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueJob, queueRoot, runQueue, type AuditJob, type RunAudit } from "../src/audit-runner.js";

import { signalWorker } from "../src/queue-worker.js";

let root: string;
// chmod-based denial is a no-op for uid 0: the kernel ignores permission bits
// for root, so these scenarios cannot be staged there.
const runningAsRoot = process.getuid?.() === 0;
const dir = "/fake/repo/for/audit-runner-tests"; // never touched as a real path — only hashed for the queue key
const origRoot = process.env.VS_QUEUE_ROOT;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "vs-queue-"));
  process.env.VS_QUEUE_ROOT = root;
});

afterEach(async () => {
  if (origRoot === undefined) delete process.env.VS_QUEUE_ROOT;
  else process.env.VS_QUEUE_ROOT = origRoot;
  try {
    chmodSync(root, 0o755);
  } catch {
    /* best-effort cleanup */
  }
  await rm(root, { recursive: true, force: true });
});

function job(sessionId: string, turnRef: string, mode: AuditJob["mode"]): AuditJob {
  return { dir, sessionId, turnRef, mode };
}

const { denyQueueOperation } = vi.hoisted(() => ({
  denyQueueOperation: vi.fn<(path: string) => void>(),
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs,
    renameSync(from: string, to: string) {
      denyQueueOperation(from);
      fs.renameSync(from, to);
    },
    rmSync(path: string, options?: Parameters<typeof fs.rmSync>[1]) {
      denyQueueOperation(path);
      fs.rmSync(path, options);
    },
  };
});
afterEach(() => denyQueueOperation.mockReset());

describe("runQueue — TESTBED drain", () => {
  it("drains every job, in enqueue order, regardless of session", async () => {
    queueJob(dir, job("s1", "t1", "testbed"));
    queueJob(dir, job("s1", "t2", "testbed"));
    queueJob(dir, job("s2", "t3", "testbed"));

    const ran: string[] = [];
    await runQueue(dir, async (j) => {
      ran.push(j.turnRef);
    });

    expect(ran).toEqual(["t1", "t2", "t3"]);
    const qdir = queueRoot(dir);
    expect(readdirSync(qdir).filter((f) => f.endsWith(".json"))).toHaveLength(0);
  });
});

describe("runQueue — LIVE supersede", () => {
  it("drops older queued jobs for the same session; only the newest runs", async () => {
    queueJob(dir, job("s1", "t1", "live"));
    queueJob(dir, job("s1", "t2", "live"));
    queueJob(dir, job("s1", "t3", "live"));

    const ran: string[] = [];
    await runQueue(dir, async (j) => {
      ran.push(j.turnRef);
    });

    expect(ran).toEqual(["t3"]);
    const qdir = queueRoot(dir);
    expect(readdirSync(qdir).filter((f) => f.endsWith(".json"))).toHaveLength(0); // dropped, not left behind
  });

  it("does not supersede across different sessions", async () => {
    queueJob(dir, job("s1", "t1", "live"));
    queueJob(dir, job("s2", "t2", "live"));

    const ran: string[] = [];
    await runQueue(dir, async (j) => {
      ran.push(j.turnRef);
    });

    expect(ran.sort()).toEqual(["t1", "t2"]);
  });
});

describe("runQueue — crash safety (R8)", () => {
  it("a job that throws is moved to dead/ with its error; the drain keeps going; the lock is released", async () => {
    queueJob(dir, job("s1", "bad", "testbed"));
    queueJob(dir, job("s2", "good", "testbed"));

    const ran: string[] = [];
    await runQueue(dir, async (j) => {
      if (j.turnRef === "bad") throw new Error("audit blew up");
      ran.push(j.turnRef);
    });

    expect(ran).toEqual(["good"]);
    const qdir = queueRoot(dir);
    expect(existsSync(join(qdir, ".lock"))).toBe(false);
    const deadFiles = readdirSync(join(qdir, "dead"));
    expect(deadFiles.some((f) => f.includes("bad") && f.endsWith(".json"))).toBe(true);
    expect(deadFiles.some((f) => f.endsWith(".error.txt"))).toBe(true);
  });

  it("the runner survives a crashed job — a later runQueue call processes normally", async () => {
    queueJob(dir, job("s1", "bad", "testbed"));
    await runQueue(dir, async () => {
      throw new Error("boom");
    });

    queueJob(dir, job("s2", "next", "testbed"));
    const ran: string[] = [];
    await runQueue(dir, async (j) => {
      ran.push(j.turnRef);
    });
    expect(ran).toEqual(["next"]);
  });

  it("runQueue never throws even if runAudit is pathological", async () => {
    queueJob(dir, job("s1", "t1", "testbed"));
    await expect(
      runQueue(dir, async () => {
        throw new Error("nope");
      }),
    ).resolves.toBeUndefined();
  });
});

describe("runQueue — lock", () => {
  it("drains a job published while an empty worker still holds the lock", async () => {
    const ran: string[] = [];
    const draining = runQueue(dir, async (next) => {
      ran.push(next.turnRef);
    });
    queueJob(dir, job("s1", "at-release", "testbed"));
    signalWorker(dir);
    await draining;
    expect(ran).toEqual(["at-release"]);
    expect(existsSync(join(queueRoot(dir), ".lock"))).toBe(false);
  });

  it("a stale lock (dead pid) is reclaimed rather than blocking forever", async () => {
    const qdir = queueRoot(dir);
    mkdirSync(qdir, { recursive: true });
    // A pid guaranteed to be dead: spawn a child synchronously, capture its
    // pid, and only use it after the process has already exited.
    const { pid } = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    writeFileSync(join(qdir, ".lock"), String(pid), "utf8");

    queueJob(dir, job("s1", "t1", "testbed"));
    const ran: string[] = [];
    await runQueue(dir, async (j) => {
      ran.push(j.turnRef);
    });

    expect(ran).toEqual(["t1"]);
    expect(existsSync(join(qdir, ".lock"))).toBe(false);
  });

  it("serializes two concurrent runQueue calls — jobs never run concurrently, none are lost", async () => {
    queueJob(dir, job("s1", "t1", "testbed"));
    queueJob(dir, job("s2", "t2", "testbed"));

    let concurrent = 0;
    let maxConcurrent = 0;
    const ran: string[] = [];
    const slow: RunAudit = async (j) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 30));
      ran.push(j.turnRef);
      concurrent--;
    };

    await Promise.all([runQueue(dir, slow), runQueue(dir, slow)]);

    expect(maxConcurrent).toBe(1); // never two jobs (or two drains) running at once
    expect(ran.sort()).toEqual(["t1", "t2"]); // both jobs still got processed by whichever runner held the lock
  });

  it.each(["testbed", "live"] as const)("bounds claim or supersede retries in %s mode", async (mode) => {
    const head = queueJob(dir, job("s1", "t1", mode));
    queueJob(dir, job("s1", "t2", mode));
    denyQueueOperation.mockImplementation((file) => {
      if (file === head) throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    const audit = vi.fn<RunAudit>();
    await runQueue(dir, audit);

    expect(audit).not.toHaveBeenCalled();
    expect(denyQueueOperation.mock.calls.filter(([file]) => file === head)).toHaveLength(4);
    expect(existsSync(head)).toBe(true);
    expect(existsSync(join(queueRoot(dir), ".lock"))).toBe(false);
  });

  it.skipIf(runningAsRoot)("preserves a claimed job when the filesystem denies the dead-letter move", async () => {
    const file = queueJob(dir, job("s1", "t1", "testbed"));
    const dead = join(queueRoot(dir), "dead");
    await runQueue(dir, async () => {
      chmodSync(dead, 0o555);
      throw new Error("audit failed");
    });
    chmodSync(dead, 0o755);
    expect(existsSync(`${file}.claimed-${process.pid}`)).toBe(true);
  });

});

describe("listPending hygiene — the drain must never consume non-job JSON (the silent-sentinel bug)", () => {
  it("leaves the sync-path watermark and foreign JSON untouched while consuming real jobs", async () => {
    const qdir = queueRoot(dir);
    mkdirSync(join(qdir, "state"), { recursive: true });
    queueJob(dir, job("s1", "t1", "live"));
    // The exact file the drain used to eat: the sync-path watermark, plus an
    // arbitrary foreign JSON. Neither matches the enqueue pattern.
    writeFileSync(join(qdir, "last-audit.json"), JSON.stringify({ ts: 42 }));
    writeFileSync(join(qdir, "state", "last-audit.json"), JSON.stringify({ ts: 77 }));
    writeFileSync(join(qdir, "notes.json"), JSON.stringify({ foo: 1 }));
    // A completed malformed publication is quarantined with its error.
    writeFileSync(join(qdir, "0000000000000-01__x__y.json"), JSON.stringify({ nope: true }));

    const ran: string[] = [];
    await runQueue(dir, async (j) => {
      ran.push(j.turnRef);
    });

    expect(ran).toEqual(["t1"]);
    expect(existsSync(join(qdir, "last-audit.json"))).toBe(true);
    expect(existsSync(join(qdir, "state", "last-audit.json"))).toBe(true);
    expect(existsSync(join(qdir, "notes.json"))).toBe(true);
    expect(existsSync(join(qdir, "0000000000000-01__x__y.json"))).toBe(false);
    expect(readdirSync(join(qdir, "dead")).sort()).toEqual([
      "0000000000000-01__x__y.json", "0000000000000-01__x__y.json.error.txt",
    ]);
  });
});

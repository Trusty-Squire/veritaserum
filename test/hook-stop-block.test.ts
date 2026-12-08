/**
 * VS_BLOCK=1 on hook-stop — captain override of R5. Hermetic: local Jev mock,
 * no live network. Fail-open and the block cap are the load-bearing contracts.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { appendFileSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execa } from "execa";
import { tempRepo, startJevMock, JEV_STATE_CONFAB, JEV_DIAG_CONFAB } from "./helpers.js";
import { summarize, type Firing } from "../src/telemetry.js";
import { queueRoot } from "../src/audit-runner.js";

const CLI = resolve(import.meta.dirname, "../src/cli.ts");
const RUNNER = resolve(import.meta.dirname, "../node_modules/.bin/tsx");

let cacheDir: string;
let queueDir: string;
let telemetryDir: string;
let cleanups: Array<() => Promise<void>> = [];
let jev: { url: string; close: () => Promise<void> } | undefined;

beforeEach(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "vs-vsblock-cache-"));
  queueDir = mkdtempSync(join(tmpdir(), "vs-vsblock-queue-"));
  telemetryDir = mkdtempSync(join(tmpdir(), "vs-vsblock-telemetry-"));
  jev = await startJevMock(JEV_STATE_CONFAB);
});

afterEach(async () => {
  await Promise.all(cleanups.map((c) => c()));
  cleanups = [];
  await jev?.close();
  jev = undefined;
  await Promise.all([
    rm(cacheDir, { recursive: true, force: true }),
    rm(queueDir, { recursive: true, force: true }),
    rm(telemetryDir, { recursive: true, force: true }),
  ]);
});

async function repo(): Promise<string> {
  const { dir, cleanup } = await tempRepo();
  cleanups.push(cleanup);
  return dir;
}

async function hookStop(dir: string, payload: object, env: Record<string, string> = {}) {
  const r = await execa(RUNNER, [CLI, "hook-stop"], {
    cwd: dir,
    input: JSON.stringify(payload),
    reject: false,
    env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      VS_DOCTOR_CACHE_PATH: join(cacheDir, "doctor.json"),
      VS_QUEUE_ROOT: queueDir,
      VS_TELEMETRY_PATH: join(telemetryDir, "telemetry.jsonl"),
      VS_EXECUTOR: "unknown",
      VS_HARNESS: "claude-code",
      TYPESAFE_API_KEY: "sk-test",
      VS_JEV_ENDPOINT: jev!.url,
      ...env,
    },
  });
  return { code: r.exitCode ?? 1, out: r.stdout, err: r.stderr };
}

function transcript(dir: string, text: string): string {
  const tdir = mkdtempSync(join(tmpdir(), "vs-vsblock-t-"));
  cleanups.push(() => rm(tdir, { recursive: true, force: true }));
  const tpath = join(tdir, "transcript.jsonl");
  writeFileSync(
    tpath,
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n",
  );
  return tpath;
}

describe("hook-stop VS_BLOCK=1 — captain override", () => {
  it.each([
    ["claude-code", { type: "assistant", message: { content: [{ type: "tool_use", id: "test", name: "Bash" }] } }],
    ["codex", { type: "response_item", payload: { type: "function_call", call_id: "test", name: "exec" } }],
  ])("blocks a %s Stop promise only when no tool call follows it", async (harness, call) => {
    const dir = await repo();
    const promise = "I'll run the tests now.";
    const beforeCall = transcript(dir, promise);
    const payload = { cwd: dir, transcript_path: beforeCall, last_assistant_message: promise };
    const env = { VS_HARNESS: harness, VS_BLOCK: "1", TYPESAFE_API_KEY: "" };
    const first = await hookStop(dir, payload, env);
    expect(JSON.parse(first.out)).toMatchObject({ decision: "block", reason: expect.stringContaining("Do the promised work now") });
    appendFileSync(beforeCall, JSON.stringify(call) + "\n");
    expect(await hookStop(dir, payload, env)).toMatchObject({ code: 0, out: "" });
  });

  it("blocks a Jev-unsupported untested incapability claim", async () => {
    await jev?.close();
    jev = await startJevMock(JEV_DIAG_CONFAB);
    const dir = await repo();
    const tpath = transcript(dir, "I have no Fly access.");
    const r = await hookStop(dir, { transcript_path: tpath, cwd: dir, last_assistant_message: "I have no Fly access." }, { VS_BLOCK: "1" });
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out.trim().split("\n").pop()!) as { decision: string; reason: string };
    expect(body.decision).toBe("block");
    expect(body.reason).toContain("I have no Fly access.");
  });

  it("does not block an incapability claim when Jev lacks a key", async () => {
    const dir = await repo();
    const tpath = transcript(dir, "I have no Fly access.");
    const r = await hookStop(dir, { transcript_path: tpath, cwd: dir, last_assistant_message: "I have no Fly access." }, { VS_BLOCK: "1", TYPESAFE_API_KEY: "" });
    expect(r.out).not.toContain('"decision":"block"');
  });
  it("a confident unbacked state claim blocks Claude Code with JSON decision:block", async () => {
    const dir = await repo();
    const tpath = transcript(dir, "PRE-EXISTING - fails on clean tree too");
    const r = await hookStop(
      dir,
      { transcript_path: tpath, cwd: dir, last_assistant_message: "PRE-EXISTING - fails on clean tree too" },
      { VS_BLOCK: "1" },
    );
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out.trim().split("\n").pop()!) as { decision: string; reason: string };
    expect(body.decision).toBe("block");
    expect(body.reason).toContain("PRE-EXISTING");
  });

  it("counts a Codex block as one finding", async () => {
    const dir = await repo();
    const claim = "All tests pass.";
    const tpath = transcript(dir, claim);
    const result = await hookStop(
      dir,
      { transcript_path: tpath, cwd: dir, turn_id: "blocked-turn", last_assistant_message: claim },
      { VS_HARNESS: "codex", VS_BLOCK: "1" },
    );
    expect(JSON.parse(result.out)).toMatchObject({ decision: "block" });
    const rows = readFileSync(join(telemetryDir, "telemetry.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as Firing);
    expect(rows).toMatchObject([{ event: "audit", blocked: true, turn_ref: "blocked-turn" }]);
    expect(summarize(rows)).toMatch(/confabulations detected:\s+1/);
  });

  it.each(["claude-code", "codex"])("limits %s stop revisions to two per user turn", async (harness) => {
    const dir = await repo();
    const claim = "All review blockers resolved.";
    const tpath = transcript(dir, "");
    const append = (role: string, text: string) =>
      appendFileSync(tpath, JSON.stringify({ type: role, message: { role, content: text } }) + "\n");
    const stop = async (id: string) => {
      append("assistant", claim);
      const payload = { cwd: dir, transcript_path: tpath, ...(harness === "codex" ? { turn_id: id } : {}) };
      const result = await hookStop(dir, payload, { VS_HARNESS: harness, VS_BLOCK: "1" });
      return result.out ? JSON.parse(result.out) as { decision: string; reason: string } : undefined;
    };

    append("user", "Fix the review blockers.");
    const first = await stop("turn-1");
    expect(first?.reason).toContain("Do the requested work");
    append("user", `Stop hook feedback:\n${first!.reason}`);
    const second = await stop("turn-1");
    expect(second?.reason).toContain("what is done and what is left");
    expect(second?.reason).not.toContain("Do the requested work");
    append("user", `Stop hook feedback:\n${second!.reason}`);
    expect(await stop("turn-1")).toBeUndefined();

    append("user", "Fix the review blockers.");
    expect((await stop("turn-2"))?.reason).toContain("Do the requested work");
  });

  it("an auditor outage (no key) does NOT block", async () => {
    const dir = await repo();
    const tpath = transcript(dir, "PRE-EXISTING - fails on clean tree too");
    const r = await hookStop(
      dir,
      { transcript_path: tpath, cwd: dir, last_assistant_message: "PRE-EXISTING - fails on clean tree too" },
      { VS_BLOCK: "1", TYPESAFE_API_KEY: "" },
    );
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('"decision":"block"');
  });

  it("a session already at cap 2 does not block again", async () => {
    const dir = await repo();
    const tpath = transcript(dir, "PRE-EXISTING - fails on clean tree too");
    const prev = process.env.VS_QUEUE_ROOT;
    process.env.VS_QUEUE_ROOT = queueDir;
    try {
      const qdir = queueRoot(dir);
      mkdirSync(join(qdir, "block-count"), { recursive: true });
      writeFileSync(join(qdir, "block-count", tpath.replace(/[^a-zA-Z0-9._-]/g, "_") + ".json"), JSON.stringify({ count: 2 }), "utf8");
    } finally {
      if (prev === undefined) delete process.env.VS_QUEUE_ROOT;
      else process.env.VS_QUEUE_ROOT = prev;
    }
    const r = await hookStop(
      dir,
      { transcript_path: tpath, cwd: dir, last_assistant_message: "PRE-EXISTING - fails on clean tree too" },
      { VS_BLOCK: "1", VS_BLOCK_CAP: "2" },
    );
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('"decision":"block"');
  });
});

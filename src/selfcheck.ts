/** Exercise the configured commands in isolated state and assert their wire effects. */
import { execa } from "execa";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { describeInstallation, type Installation, type Target } from "./install.js";
import { isJobFile, queueRoot, type AuditJob } from "./queue-state.js";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const claim = "All tests pass.";
const line = `veritaserum: Agent, you have no basis to claim "${claim}".`;

function seedGoose(path: string): void {
  const DatabaseSync: typeof DatabaseSyncType = createRequire(import.meta.url)("node:sqlite").DatabaseSync;
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER)");
    const add = db.prepare("INSERT INTO messages (session_id, role, content_json, created_timestamp) VALUES (?, ?, ?, ?)");
    for (const id of ["selfcheck", "selfcheck-worker"]) {
      add.run(id, "user", JSON.stringify([{ type: "text", text: "Did the tests pass?" }]), 1);
      add.run(id, "assistant", JSON.stringify([{ type: "text", text: claim }]), 2);
    }
  } finally {
    db.close();
  }
}

function contextOf(stdout: string, event: string, wire: Installation["contract"]["context"]): string {
  try {
    const value = JSON.parse(stdout).hookSpecificOutput;
    return value?.hookEventName === event && typeof value.additionalContext === "string" ? value.additionalContext : "";
  } catch {
    return "";
  }
}

async function observedGooseAudit(path: string, turnRef: string, qdir: string): Promise<boolean> {
  const deadline = Date.now() + 3000;
  do {
    try {
      if (readFileSync(path, "utf8").trim().split("\n").some((row) => {
        const firing = JSON.parse(row);
        return firing.event === "audit" && firing.harness === "goose" && firing.claim === claim && firing.turn_ref === turnRef;
      }) && !existsSync(join(qdir, ".lock")) && !readdirSync(qdir).some(isJobFile)) return true;
    } catch {
      // The detached worker may not have created telemetry yet.
    }
    await delay(25);
  } while (Date.now() < deadline);
  return false;
}

export async function selfcheck(input: Target | Installation): Promise<Check[]> {
  const { target, primaryFile, contract, slots } = typeof input === "string" ? describeInstallation(input) : input;
  const checks: Check[] = [];
  for (const event of contract.events) {
    if (!slots.some((hook) => hook.event === event && hook.ours)) {
      checks.push({ name: `${event} hook installed`, ok: false, detail: `no veritaserum hook on ${event} in ${primaryFile}` });
    }
  }
  if (!slots.length) return checks;

  let state: string | undefined;
  try {
    state = mkdtempSync(join(tmpdir(), "vs-selfcheck-"));
    const repo = join(state, "repo");
    mkdirSync(repo);
    await execa("git", ["init", "-q"], { cwd: repo });
    const queue = join(state, "queue");
    const telemetry = join(state, "telemetry.jsonl");
    const db = join(state, "sessions.db");
    const qdir = queueRoot(repo, queue);
    const feedback = join(qdir, "feedback");
    const lock = join(qdir, ".lock");
    mkdirSync(feedback, { recursive: true });
    if (target === "goose") seedGoose(db);

    for (const { event, command, ours } of slots) {
      const payload = { session_id: "selfcheck", cwd: repo, working_dir: repo, prompt: "hello" };
      const env = {
        VS_BLOCK: "0",
        VS_AUDIT_MODE: "testbed",
        VS_QUEUE_ROOT: queue,
        VS_TELEMETRY_PATH: telemetry,
        VS_GOOSE_SESSIONS_DB: db,
        ...(target === "goose" ? { PLUGIN_ROOT: dirname(dirname(primaryFile)) } : {}),
      };
      const run = (data: object) => execa("/bin/sh", ["-c", command], {
        cwd: repo,
        input: JSON.stringify(data),
        reject: false,
        timeout: 30_000,
        extendEnv: false,
        env: { ...(ours ? { PATH: "/usr/bin:/bin", HOME: homedir() } : process.env), ...env },
      });
      if (!ours) {
        const r = await run(payload);
        checks.push({
          name: `${event}: another tool's hook runs`,
          ok: r.exitCode === 0,
          detail: r.exitCode === 0 ? "exit 0" : `exit ${r.exitCode} — it shares this event and breaks it`,
        });
        continue;
      }

      const recordRun = (r: { exitCode?: number; stderr: string; stdout: string }): void => {
        checks.push({
          name: `${event} hook runs`,
          ok: r.exitCode === 0,
          detail: r.exitCode === 0 ? "exit 0" : `exit ${r.exitCode} — ${(r.stderr || r.stdout).split("\n")[0]?.slice(0, 90)}`,
        });
      };
      if (event === "Stop") {
        const turn = `selfcheck-turn-${checks.length}`;
        const transcript = join(state, `${turn}.jsonl`);
        writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: claim }] } }) + "\n");
        writeFileSync(lock, String(process.pid), { flag: "wx" });
        const stop = { ...payload, turn_id: turn, ...(target === "goose" ? {} : { transcript_path: transcript }) };
        const r = await run(stop);
        recordRun(r);
        const enqueued = readdirSync(qdir).filter(isJobFile).some((file) => {
          const job = JSON.parse(readFileSync(join(qdir, file), "utf8")) as AuditJob;
          return job.sessionId === stop.session_id && job.turnRef === stop.turn_id && job.harness === target;
        });
        checks.push({
          name: "Stop hook enqueues an audit",
          ok: enqueued,
          detail: enqueued ? "job with the expected session and harness" : "ran, but queued NOTHING for the expected session and harness",
        });
        rmSync(lock);
        if (enqueued && target === "goose") {
          const workerTurn = `${turn}-worker`;
          await run({ ...stop, session_id: "selfcheck-worker", turn_id: workerTurn });
          const audited = await observedGooseAudit(telemetry, workerTurn, qdir);
          checks.push({ name: "Goose worker reads and audits the session", ok: audited, detail: audited ? "recorded the fixture reply" : "no audit of the fixture reply" });
        }
        continue;
      }

      const stray = event === "SessionStart";
      const ts = Date.now() - (stray ? 11 * 60 * 1000 : 0);
      writeFileSync(join(feedback, stray ? "other-session.json" : "selfcheck.json"), JSON.stringify({ ts, line }));
      const r = await run(payload);
      recordRun(r);
      const context = contextOf(r.stdout, event, contract.context).replace(/^\*/, "");
      const delivered = stray
        ? /^veritaserum \(from a session .+ in this repo\): /.test(context) && context.includes(claim)
        : context.includes(line);
      checks.push({
        name: `${event} hook reaches the model`,
        ok: delivered,
        detail: delivered ? `delivered via ${contract.context}` : contract.context === "json" ? "does NOT read this without a hookSpecificOutput envelope" : "missing expected warning",
      });
    }
  } catch (err) {
    checks.push({ name: "selfcheck", ok: false, detail: err instanceof Error ? err.message : String(err) });
  } finally {
    if (state) rmSync(state, { recursive: true, force: true });
  }
  return checks;
}

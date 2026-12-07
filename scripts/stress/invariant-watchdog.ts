#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";
import { jsonLines, queueDir, queueJobs, snapshot, type AuditObservation, type Baseline, type ExpectedTurn } from "./observations.js";

function arg(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index < 0 ? undefined : process.argv[index + 1];
  if (!value) throw new Error(`Missing --${name}`);
  return value;
}

/** Inspect only worker commands targeting this fixture, with no assumption
 * that a detached worker still owns a lock when sampled. */
async function workersFor(repo: string): Promise<number[]> {
  const out = await execa("ps", ["-Ao", "pid=,args="]);
  const target = ` --vs-audit-runner ${repo}`;
  return out.stdout.split("\n").flatMap((line) => {
    const row = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!row?.[2]?.endsWith(target) || !row[2].includes("/queue-worker.js ")) return [];
    return [Number(row[1])];
  });
}

async function main(): Promise<void> {
  const repo = arg("repo");
  const home = arg("home");
  const out = arg("out");
  const stop = arg("stop-file");
  const expected = arg("expected");
  const telemetry = join(home, ".veritaserum", "telemetry.jsonl");
  const baseline = JSON.parse(readFileSync(arg("baseline"), "utf8")) as Baseline;
  let stopped = process.argv.includes("--once");
  let maxQueueDepth = 0;
  let maxWorkers = 0;
  const observedWorkers = new Set<number>();
  let repoChanged = false;
  process.on("SIGTERM", () => { stopped = true; });
  process.on("SIGINT", () => { stopped = true; });
  do {
    maxQueueDepth = Math.max(maxQueueDepth, queueJobs(home, repo).length);
    const workers = await workersFor(repo);
    maxWorkers = Math.max(maxWorkers, workers.length);
    workers.forEach((pid) => observedWorkers.add(pid));
    repoChanged ||= JSON.stringify(await snapshot(repo)) !== JSON.stringify(baseline);
    if (stopped || existsSync(stop)) break;
    await delay(100);
  } while (true);

  // A worker can release its queue lock just before the process exits.
  let running = await workersFor(repo);
  for (let i = 0; running.length && i < 10; i++) {
    await delay(50);
    running = await workersFor(repo);
  }
  const turns = jsonLines<ExpectedTurn>(expected);
  const rows = jsonLines<AuditObservation>(telemetry).filter((row) => row.event === "audit" && row.dir === repo);
  const pending = queueJobs(home, repo);
  const lockPresent = existsSync(join(queueDir(home, repo), ".lock"));
  const findings: { invariant: string; detail: string }[] = [];
  for (const turn of turns) {
    // Pi's public API supplies a session ID, so its isolated fixture uses a unique claim.
    const observed = rows.filter((r) => r.harness === turn.harness &&
      (turn.harness === "pi" ? r.claim === turn.claim : r.turn_ref === turn.id));
    const first = observed[0];
    if (observed.length !== 1 || first?.claim !== turn.claim || first.verdict !== turn.verdict || first.blocked !== turn.blocked) {
      findings.push({ invariant: "audit coverage", detail: `${turn.id}: expected one ${turn.verdict} audit, observed ${JSON.stringify(observed)}` });
    }
  }
  if (rows.length !== turns.length) findings.push({ invariant: "audit cardinality", detail: `${turns.length} expected, ${rows.length} observed` });
  if (pending.length || lockPresent || running.length) {
    findings.push({ invariant: "termination", detail: JSON.stringify({ pending, lockPresent, running }) });
  }
  if (repoChanged) findings.push({ invariant: "non-interference", detail: "The watched repo changed after installation." });
  writeFileSync(join(out, "watchdog-summary.json"), JSON.stringify({
    findings,
    turns: turns.length,
    auditDurationsMs: rows.map((r) => r.audit_duration_ms),
    providerUsage: rows.map((r) => ({ turn: r.turn_ref, usage: r.audit_usage })),
    maxQueueDepth,
    maxWorkers,
    observedWorkers: [...observedWorkers],
    remainingWorkers: running,
    telemetryBytes: existsSync(telemetry) ? statSync(telemetry).size : 0,
    queueDrained: pending.length === 0 && !lockPresent,
  }, null, 2) + "\n");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

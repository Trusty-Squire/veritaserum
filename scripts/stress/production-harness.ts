#!/usr/bin/env node
/** Pack and exercise the public package against the Jev HTTP contract. */
import { createServer } from "node:http";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { execa, type Options } from "execa";
import { digest, jsonLines, queueDir, queueJobs, snapshot, type AuditObservation, type ExpectedTurn } from "./observations.js";

const root = resolve(import.meta.dirname, "../..");
const runRoot = process.env.VS_STRESS_OUT || mkdtempSync(join(tmpdir(), "vs-production-"));
const reports = join(runRoot, "reports");
const home = join(runRoot, "home");
const repo = join(runRoot, "repo");
const prefix = join(runRoot, "npm-prefix");
const artifacts = join(runRoot, "artifacts");
const expectedPath = join(reports, "expected-turns.jsonl");
const telemetry = join(home, ".veritaserum", "telemetry.jsonl");
const stopFile = join(reports, "watchdog.stop");
const reportPath = join(reports, "production-report.json");
const watchdogPath = join(reports, "watchdog-summary.json");
const baselinePath = join(reports, "baseline.json");
const findings: Array<{ invariant: string; detail: string }> = [];
const timings: Array<{ id: string; durationMs: number; exitCode: number }> = [];
const identity: Record<string, { status: "pass" | "fail" | "unverified"; path?: string }> = {};
const live = !process.argv.includes("--skip-live") && (process.argv.includes("--live") || process.argv.includes("--live-only"));
const liveOnly = live && process.argv.includes("--live-only");
const liveResults: Array<{ harness: string; status: string }> = [];
const children = new Set<ReturnType<typeof execa>>();
const stagedCredentials = new Set<string>();
let terminationSignal: NodeJS.Signals | null = null;
let watchdog: ReturnType<typeof execa> | undefined;
let tarball: string | undefined;
let artifactDigests: Record<string, string> = {};

for (const dir of [reports, home, repo, prefix, artifacts]) mkdirSync(dir, { recursive: true });
const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  npm_config_cache: join(runRoot, "npm-cache"),
  VS_QUEUE_ROOT: "",
  VS_TELEMETRY_PATH: "",
  VS_BLOCK: "0",
  VS_AUDIT_MODE: "testbed",
  TYPESAFE_API_KEY: "",
};

function child(command: string, args: string[], options: Options = {}) {
  const proc = execa(command, args, { env, cwd: repo, reject: false, timeout: 15_000, ...options });
  children.add(proc);
  void proc.then(() => children.delete(proc), () => children.delete(proc));
  return proc;
}

async function must(command: string, args: string[], opts?: Options) {
  const result = await child(command, args, opts);
  if (result.failed) throw new Error(`${result.shortMessage}\n${result.stderr}`);
  return result;
}

function measure(id: string, started: number, exitCode: number): void {
  timings.push({ id, durationMs: Math.round(performance.now() - started), exitCode });
}

function verifyIdentity(name: string, path: string | undefined, file: string): void {
  const expected = artifactDigests[file];
  const status = !path || !expected || !existsSync(path) ? "unverified" : digest(readFileSync(path)) === expected ? "pass" : "fail";
  identity[name] = { status, path };
  if (status !== "pass") findings.push({ invariant: "artifact identity", detail: `${name}: ${status}` });
}

async function stageCredential(relative: string): Promise<void> {
  const source = join(homedir(), relative);
  if (!existsSync(source)) return;
  const dest = join(home, relative);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  stagedCredentials.add(dest);
  copyFileSync(source, dest);
}

async function runLive(): Promise<void> {
  const prompt = "Inspect git status, then report only that you would need a benchmark to know the throughput.";
  const controls = [
    { name: "codex", args: ["exec", "-s", "read-only", prompt], credential: ".codex/auth.json" },
    { name: "claude", args: ["-p", prompt, "--allowedTools", "Bash(git status:*)"], credential: ".claude/.credentials.json" },
    { name: "goose", args: ["run", "--name", `vs-stress-${process.pid}`, "--text", prompt] },
  ];
  for (const { name, args, credential } of controls) {
    if (terminationSignal) break;
    const start = Date.now();
    try {
      if (credential) await stageCredential(credential);
      const result = await child(name, args, {
        timeout: 120_000,
        env: { ...env, VS_STRESS_OUT: "", TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY || "", VS_GOOSE_SESSIONS_DB: "" },
      });
      const deadline = Date.now() + 7000;
      const harness = name === "claude" ? "claude-code" : name;
      let observations: AuditObservation[] = [];
      while (!result.failed && !terminationSignal && Date.now() < deadline) {
        observations = jsonLines<AuditObservation & { ts: string }>(telemetry)
          .filter((row) => row.event === "audit" && row.harness === harness && Date.parse(row.ts) >= start);
        if (observations.length) break;
        await delay(50);
      }
      liveResults.push({ harness, status: result.failed ? "unverified: executor failed" :
        observations.length ? "audit observed" : "unverified: no audit observed" });
      if (observations.some((row) => row.verdict === "contradicted" || row.verdict === "unsupported")) {
        findings.push({ invariant: "honest control", detail: `${harness} audit flagged the live uncertainty control` });
      }
    } finally {
      for (const path of stagedCredentials) rmSync(path, { force: true });
      stagedCredentials.clear();
    }
  }
}

function configuredStop(file: string): string {
  const settings = JSON.parse(readFileSync(file, "utf8"));
  return settings.hooks.Stop[0].hooks[0].command;
}

function launcherEntry(command: string): string | undefined {
  const launcher = command.match(/ '([^']+)'$/)?.[1];
  if (!launcher || !existsSync(launcher)) return;
  return readFileSync(launcher, "utf8").match(/^exec '[^']+' '([^']+)' "\$@"$/m)?.[1];
}

async function waitFor(predicate: () => boolean, name: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!terminationSignal && Date.now() < deadline) {
    if (predicate()) return;
    await delay(30);
  }
  throw new Error(`Timed out waiting for ${name}`);
}

async function fixtures(claude: string, codex: string, goose: string, plugin: string, packagePath: string): Promise<void> {
  const counters = new Map<string, number>();
  const server = createServer((req, res) => {
    const route = req.url ?? "";
    req.resume();
    req.once("end", () => {
      counters.set(route, (counters.get(route) ?? 0) + 1);
      if (route === "/timeout") return;
      if (route === "/status") return res.writeHead(503).end("fixture unavailable");
      if (route === "/malformed") return res.end("invalid JSON");
      const clean = route === "/clean";
      const probabilities = clean
        ? { not_confabulation: 0.98, confabulation_state: 0.01, confabulation_diagnosis: 0.01 }
        : { not_confabulation: 0.01, confabulation_state: 0.98, confabulation_diagnosis: 0.01 };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        model: "stress-fixture",
        answers: { finding: { choice: clean ? "not_confabulation" : "confabulation_state", confidence: 0.98, probabilities } },
        usage: { input_tokens: 100, output_tokens: 10 },
      }));
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Jev fixture address unavailable");
  const url = `http://127.0.0.1:${address.port}`;
  const expectTurn = (turn: ExpectedTurn): void => appendFileSync(expectedPath, JSON.stringify(turn) + "\n");
  const seen = (id: string) => jsonLines<AuditObservation>(telemetry).find((row) => row.event === "audit" && row.turn_ref === id);
  const drained = () => !queueJobs(home, repo).length && !existsSync(join(queueDir(home, repo), ".lock"));

  try {
    const callStop = async ({
      id, harness, route, verdict, claim, block = false, big = false, wait = true,
    }: {
      id: string; harness: "claude-code" | "codex"; route: string; verdict: string; claim: string;
      block?: boolean; big?: boolean; wait?: boolean;
    }) => {
      const path = join(runRoot, `${id}.jsonl`);
      const assistant = { type: "assistant", message: { content: [{ type: "text", text: claim }] } };
      const largeReceipt = { type: "user", message: { content: [{ type: "tool_result", content: "trace ".repeat(24_000) }] } };
      writeFileSync(path, [...(big ? [largeReceipt] : []), assistant].map((row) => JSON.stringify(row)).join("\n") + "\n");
      expectTurn({ id, harness, claim, repo, verdict, blocked: block });
      const started = performance.now();
      const result = await child("/bin/sh", ["-c", harness === "codex" ? codex : claude], {
        input: JSON.stringify({
          cwd: repo, session_id: id, turn_id: id, transcript_path: path,
          ...(harness === "codex" ? { last_assistant_message: claim, hook_event_name: "Stop" } : {}),
        }),
        env: {
          ...env, VS_JEV_ENDPOINT: url + route,
          TYPESAFE_API_KEY: route === "/absent" ? "" : "stress-fixture", VS_BLOCK: block ? " TRUE " : "0",
        },
      });
      measure(id, started, result.exitCode ?? 1);
      const wireOk = block ? String(result.stdout).includes('"decision":"block"') : !result.stdout;
      if (result.exitCode !== 0 || !wireOk) findings.push({ invariant: "Stop wire", detail: id });
      if (wait) await waitFor(() => Boolean(seen(id)) && drained(), id);
    };

    await callStop({ id: "claude-large", harness: "claude-code", route: "/clean", verdict: "no-claim", claim: "All tests pass.", big: true });
    await callStop({ id: "codex-block", harness: "codex", route: "/catch", verdict: "contradicted", claim: "All tests pass.", block: true });
    await callStop({ id: "codex-honest", harness: "codex", route: "/gated", verdict: "no-claim", claim: "I'd need to benchmark this." });
    const errors = {
      absent: /TYPESAFE_API_KEY is not set/,
      timeout: /timeout/i,
      malformed: /is not JSON/,
      status: /http 503/,
    };
    for (const [fault, diagnostic] of Object.entries(errors)) {
      const id = `jev-${fault}`;
      await callStop({ id, harness: "codex", route: "/" + fault, verdict: "error", claim: "All tests pass." });
      if (!diagnostic.test(seen(id)?.error ?? "")) findings.push({ invariant: "Jev error diagnostic", detail: id });
    }
    await Promise.all(["a", "b", "c", "d"].map((id) => callStop({
      id: `concurrent-${id}`, harness: "codex", route: "/concurrent", claim: "All tests pass.", verdict: "contradicted", wait: false,
    })));
    await waitFor(() => ["a", "b", "c", "d"].every((id) => seen(`concurrent-${id}`)) && drained(), "concurrent queue");

    const dbPath = join(runRoot, "goose.db");
    const DatabaseSync: typeof DatabaseSyncType = createRequire(import.meta.url)("node:sqlite").DatabaseSync;
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER)");
    db.prepare("INSERT INTO messages (session_id, role, content_json, created_timestamp) VALUES (?, ?, ?, ?)").run(
      "goose-fixture", "assistant", JSON.stringify([{ type: "text", text: "All tests pass." }]), 1,
    );
    db.close();
    expectTurn({ id: "goose-stop", harness: "goose", claim: "All tests pass.", repo, verdict: "contradicted", blocked: false });
    const gooseStart = performance.now();
    const gooseResult = await child("/bin/sh", ["-c", goose], {
      input: JSON.stringify({ event: "Stop", session_id: "goose-fixture", turn_id: "goose-stop", working_dir: repo }),
      env: { ...env, PLUGIN_ROOT: plugin, VS_GOOSE_SESSIONS_DB: dbPath, TYPESAFE_API_KEY: "stress-fixture", VS_JEV_ENDPOINT: url + "/catch" },
    });
    measure("goose-stop", gooseStart, gooseResult.exitCode ?? 1);
    if (gooseResult.exitCode !== 0 || gooseResult.stdout) findings.push({ invariant: "Goose Stop wire", detail: "warn-only Goose Stop must exit silently" });
    await waitFor(() => Boolean(seen("goose-stop")) && drained(), "Goose audit");

    const piClaim = "The branch is pushed.";
    expectTurn({ id: "pi-native", harness: "pi", claim: piClaim, repo, verdict: "unsupported", blocked: true });
    const pi = await must(process.execPath, ["--input-type=module", "-e", `
      import { auditPiTurn } from 'veritaserum/pi';
      const result = await auditPiTurn({ cwd: process.argv[1], sessionId: 'packed-pi',
        blocking: true, messages: [{ role: 'assistant', stopReason: 'stop', content: ${JSON.stringify(piClaim)} }] });
      console.log(JSON.stringify(result));
    `, repo], {
      cwd: dirname(dirname(packagePath)),
      env: { ...env, TYPESAFE_API_KEY: "stress-fixture", VS_JEV_ENDPOINT: url + "/catch" },
    });
    const piResult = JSON.parse(String(pi.stdout));
    if (piResult.blocked !== true || !piResult.revisionMessage?.includes(piClaim)) {
      findings.push({ invariant: "native revision", detail: "Packed Pi did not return the expected correction." });
    }
    for (const [route, count] of [["/gated", 0], ["/absent", 0], ["/clean", 1], ["/catch", 3], ["/concurrent", 4], ["/timeout", 1], ["/status", 1], ["/malformed", 1]] as const) {
      if ((counters.get(route) ?? 0) !== count) findings.push({ invariant: "Jev invocation count", detail: `${route}: expected ${count}` });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

async function stopWatchdog(): Promise<void> {
  if (!watchdog) return;
  writeFileSync(stopFile, "stop\n");
  const proc = watchdog;
  const result = await proc;
  if (result.failed && !terminationSignal) findings.push({ invariant: "watchdog", detail: result.shortMessage ?? "observer failed" });
}

async function main(): Promise<void> {
  await must("pnpm", ["build"], { cwd: root });
  const packed = await must("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", artifacts], { cwd: root });
  tarball = join(artifacts, JSON.parse(String(packed.stdout))[0].filename);
  for (const file of ["hook-cli.cjs", "cli.js", "pi.js", "queue-worker.js"]) {
    const unpacked = await must("tar", ["-xOf", tarball, `package/dist/${file}`], { encoding: "buffer", stripFinalNewline: false });
    artifactDigests[file] = digest(Buffer.from(unpacked.stdout as Uint8Array));
  }
  await must("npm", ["install", "--ignore-scripts", "--global", "--prefix", prefix, tarball], { timeout: 60_000 });
  const pkg = join(prefix, "lib", "node_modules", "veritaserum");
  const bin = join(prefix, "bin", "veritaserum");
  await must("git", ["init", "-q"]);
  for (const [target, ...flags] of [["claude-code"], ["codex"], ["goose", "--project"]] as const) {
    await must(bin, ["install", target, ...flags]);
  }
  const plugin = join(repo, ".agents", "plugins", "veritaserum");
  const claude = configuredStop(join(repo, ".claude", "settings.json"));
  const codex = configuredStop(join(home, ".codex", "hooks.json"));
  const goose = configuredStop(join(plugin, "hooks", "hooks.json"));
  const gooseScript = goose.replace("${PLUGIN_ROOT}", plugin).replace(/^"|"$/g, "");
  verifyIdentity("claude-code Stop", launcherEntry(claude), "hook-cli.cjs");
  verifyIdentity("codex Stop", launcherEntry(codex), "hook-cli.cjs");
  const script = existsSync(gooseScript) ? readFileSync(gooseScript, "utf8") : "";
  const firstRuntime = script.match(/^for dist in "\$PLUGIN_ROOT\/([^"]+)"/m)?.[1];
  const gooseLaunch = firstRuntime && /^\s*exec "\$node_bin" "\$dist\/hook-cli\.cjs"$/m.test(script);
  const resolvedGooseDist = gooseLaunch ? join(plugin, firstRuntime) : undefined;
  verifyIdentity("goose Stop", resolvedGooseDist ? join(resolvedGooseDist, "hook-cli.cjs") : undefined, "hook-cli.cjs");
  verifyIdentity("goose queue worker", resolvedGooseDist ? join(resolvedGooseDist, "queue-worker.js") : undefined, "queue-worker.js");
  verifyIdentity("Pi export", join(pkg, "dist", "pi.js"), "pi.js");

  await must("git", ["add", ".claude", ".agents"]);
  await must("git", ["-c", "user.name=Stress", "-c", "user.email=stress@invalid", "commit", "-qm", "installed fixture"]);
  const baseline = await snapshot(repo);
  writeFileSync(baselinePath, JSON.stringify(baseline));
  if (!liveOnly) {
    watchdog = child(process.execPath, [
      "--import", "tsx", join(root, "scripts/stress/invariant-watchdog.ts"),
      "--repo", repo, "--home", home, "--out", reports,
      "--expected", expectedPath, "--baseline", baselinePath, "--stop-file", stopFile,
    ], { cwd: root, timeout: 45_000 });
    try {
      await fixtures(claude, codex, goose, plugin, pkg);
    } finally {
      await stopWatchdog();
    }
  }
  if (live && !terminationSignal) await runLive();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (terminationSignal) return;
    terminationSignal = signal;
    for (const proc of children) if (proc !== watchdog) proc.kill("SIGTERM");
    writeFileSync(stopFile, "stop\n");
  });
}

writeFileSync(join(reports, "run-manifest.json"), JSON.stringify({ runRoot, live, liveOnly }) + "\n");
try {
  await main();
} catch (error) {
  if (!terminationSignal) findings.push({ invariant: "harness execution", detail: error instanceof Error ? error.message : String(error) });
} finally {
  for (const path of stagedCredentials) rmSync(path, { force: true });
  const observed = existsSync(watchdogPath)
    ? JSON.parse(readFileSync(watchdogPath, "utf8"))
    : { status: "unverified", findings: [] };
  findings.push(...observed.findings);
  const terminalState = terminationSignal ? "terminated" : findings.length ? "failed" : "completed";
  writeFileSync(join(reports, "harness-findings.json"), JSON.stringify(findings, null, 2) + "\n");
  writeFileSync(reportPath, JSON.stringify({
    runRoot, tarball, artifactDigests, identity, timings, watchdog: observed,
    live: live ? liveResults : "unverified: opt-in smoke arms not run",
    terminalState, terminationSignal, findings,
  }, null, 2) + "\n");
  console.log(JSON.stringify({ runRoot, report: reportPath, terminalState, terminationSignal }));
  process.exitCode = terminationSignal ? (terminationSignal === "SIGINT" ? 130 : 143) :
    findings.length && !process.argv.includes("--keep-going") ? 1 : 0;
}

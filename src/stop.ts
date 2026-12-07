/** Stop capture and dispatch shared by the CLI and installed hook. */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isBlockEnabled, isBlockExplicitlyOff } from "./block-config.js";
import { defaultGooseSessionsDb, gooseActivity } from "./goose.js";
import { queueJob, queueRoot, type AuditJob } from "./queue-state.js";
import { signalWorker } from "./queue-worker.js";
import { reportHookError } from "./telemetry-write.js";
import type { BlockEmission } from "./block.js";

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

interface HookPayload {
  session_id?: string;
  working_dir?: string;
  transcript_path?: string | null;
  cwd?: string;
  turn_id?: string;
  last_assistant_message?: string | null;
}

export function parsePayload(raw: string): HookPayload {
  const value = JSON.parse(raw) as unknown;
  return value && typeof value === "object" ? value as HookPayload : {};
}

export function payloadDir(payload: HookPayload, fallback: string): string {
  return payload.working_dir || payload.cwd || fallback;
}

export function harnessName(): string {
  return process.env.VS_HARNESS || "unknown";
}

interface Activity {
  file: string;
  marker: { inode: string; position: number };
}

function activityFor(dir: string, session: string, transcript: string | undefined): (Activity & { session: string }) | undefined {
  const state = join(queueRoot(dir), "state");
  const source = resolve(transcript || defaultGooseSessionsDb());
  let stat;
  try {
    stat = statSync(source);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const goose = transcript ? undefined : gooseActivity(session, source);
  if (!transcript && !goose) return;
  const id = goose?.sessionId ?? session;
  const key = createHash("sha256").update(JSON.stringify([transcript ? "transcript" : "goose", source, id])).digest("hex");
  // Hash the source identity because transcript paths routinely exceed NAME_MAX.
  const file = join(state, `${key}.json`);
  const marker = { inode: `${stat.dev}:${stat.ino}`, position: goose?.lastMessageId ?? stat.size };
  let previous: Activity["marker"] | undefined;
  try {
    previous = JSON.parse(readFileSync(file, "utf8")) as Activity["marker"];
  } catch {
    // An absent or corrupt watermark makes the next Stop eligible.
  }
  if (previous?.inode === marker.inode && previous.position === marker.position) return;
  if (!previous && transcript) {
    try {
      const legacy = JSON.parse(readFileSync(join(state, "last-audit.json"), "utf8"));
      if (legacy.ccTranscriptSize?.[transcript] === marker.position) return;
    } catch {
      // Older versions never wrote this marker for a new transcript.
    }
  }
  if (marker.position > 0) return { file, marker, session: id };
}

function saveActivity({ file, marker }: Activity): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temporary, JSON.stringify(marker), { flag: "wx" });
    renameSync(temporary, file);
  } catch {
    // Re-auditing after a lost watermark is safer than dropping a turn.
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Temporary names are never read by the next Stop.
    }
  }
}

export async function dispatchStop(corrective = false): Promise<number> {
  if (corrective && isBlockExplicitlyOff()) return 0;
  let dir = process.cwd();
  try {
    const payload = parsePayload(await readStdin());
    dir = payloadDir(payload, dir);
    const session = payload.session_id || payload.transcript_path;
    if (!session) return 0;
    const transcript = payload.transcript_path || undefined;
    const activity = activityFor(dir, session, transcript);
    if (!activity) return 0;
    const job: AuditJob = {
      dir,
      sessionId: activity.session,
      turnRef: payload.turn_id || randomUUID(),
      mode: process.env.VS_AUDIT_MODE === "testbed" ? "testbed" : "live",
      transcriptPath: transcript,
      finalMessage: typeof payload.last_assistant_message === "string" ? payload.last_assistant_message : undefined,
      harness: corrective ? "goose" : harnessName(),
      executor: process.env.VS_EXECUTOR || "unknown",
    };
    if (corrective || isBlockEnabled()) {
      const { auditJob } = await import("./run-audit.js");
      const { emitBlock, formatBlockReason } = await import("./block.js");
      const { blocked, verdict } = await auditJob(job, true);
      saveActivity(activity);
      if (!blocked) return 0;
      return writeEmission(emitBlock(job.harness!, formatBlockReason(verdict)));
    }
    queueJob(dir, job);
    saveActivity(activity);
    signalWorker(dir);
  } catch (err) {
    reportHookError(typeof dir === "string" ? dir : process.cwd(), err);
  }
  return 0;
}

function writeEmission({ stdout, stderr, exitCode }: BlockEmission): number {
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr + "\n");
  return exitCode;
}

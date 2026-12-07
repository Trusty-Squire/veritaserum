import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { hasQueueOwner } from "./queue-lock.js";
import { queueRoot } from "./queue-state.js";
import { logFiring } from "./telemetry-write.js";

const entry = fileURLToPath(new URL("./queue-worker.js", import.meta.url));

export function signalWorker(dir: string): void {
  if (hasQueueOwner(queueRoot(dir))) return;
  // Delay detached startup so it does not compete with the returning Stop hook.
  const child = spawn(
    "/bin/sh",
    ["-c", '/bin/sleep 0.05; exec "$@"', "veritaserum-runner", process.execPath, entry, "--vs-audit-runner", dir],
    { detached: true, stdio: "ignore" },
  );
  child.once("error", (err) => reportWorkerError(dir, err));
  child.unref();
}

async function main(dir: string): Promise<void> {
  try {
    const { runQueue } = await import("./audit-runner.js");
    const { runAudit } = await import("./run-audit.js");
    await runQueue(dir, runAudit);
  } catch (err) {
    reportWorkerError(dir, err);
  }
}

function reportWorkerError(dir: string, err: unknown): void {
  logFiring({ harness: "audit-runner", event: "verify", claim: "worker startup", verdict: "error", caught: "", error: String(err), blocked: false, dir });
}

if (process.argv[1] && resolve(process.argv[1]) === entry && process.argv[2] === "--vs-audit-runner" && process.argv[3]) {
  void main(process.argv[3]);
}

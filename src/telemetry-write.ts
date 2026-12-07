import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Firing } from "./telemetry.js";

export function telemetryPath(): string {
  return process.env.VS_TELEMETRY_PATH || join(homedir(), ".veritaserum", "telemetry.jsonl");
}

export function logFiring(f: Omit<Firing, "ts">): void {
  try {
    const p = telemetryPath();
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify({ ts: new Date().toISOString(), ...f }) + "\n");
  } catch {
    /* telemetry must never break the hook */
  }
}

export function reportHookError(dir: string, error: unknown): void {
  logFiring({
    harness: process.env.VS_HARNESS || "unknown",
    event: "stop",
    claim: "",
    verdict: "error",
    caught: "",
    error: error instanceof Error ? error.message : String(error),
    blocked: false,
    dir,
  });
}

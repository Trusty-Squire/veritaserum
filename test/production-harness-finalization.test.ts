import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");

describe("production stress harness finalization", () => {
  it("writes the reports and stages no credentials when SIGTERM interrupts a hermetic run", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "vs-final-"));
    const home = join(scratch, "home");
    const run = join(scratch, "run");
    const reports = join(run, "reports");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), "fixture marker");
    const child = execa(process.execPath, ["--import", "tsx", "scripts/stress/production-harness.ts", "--skip-live"], {
      cwd: ROOT, env: { HOME: home, VS_STRESS_OUT: run }, reject: false, timeout: 15_000,
    });
    try {
      const deadline = Date.now() + 8000;
      while (!existsSync(join(reports, "run-manifest.json")) && Date.now() < deadline) await delay(25);
      expect(existsSync(join(reports, "run-manifest.json"))).toBe(true);
      expect(existsSync(join(run, "home", ".codex", "auth.json"))).toBe(false);
      child.kill("SIGTERM");
      await child;
      const report = JSON.parse(readFileSync(join(reports, "production-report.json"), "utf8"));
      expect(report).toMatchObject({ terminalState: "terminated", terminationSignal: "SIGTERM" });
      expect(existsSync(join(reports, "harness-findings.json"))).toBe(true);
      expect(existsSync(join(run, "home", ".codex", "auth.json"))).toBe(false);
    } finally {
      child.kill("SIGTERM");
      await child;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

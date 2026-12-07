import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAuditor } from "../src/resolve.js";
import { JEV_MODEL } from "../src/jev.js";

const ENV_KEYS = ["TYPESAFE_API_KEY", "PATH", "VS_AUDITOR", "OPENROUTER_API_KEY"] as const;
let saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
let shimDir: string;

beforeEach(async () => {
  shimDir = await mkdtemp(join(tmpdir(), "vs-resolve-shim-"));
  saved = {};
  for (const k of ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) saved[k] = v;
  }
  process.env.PATH = `${shimDir}:/usr/bin:/bin`;
  delete process.env.TYPESAFE_API_KEY;
  delete process.env.VS_AUDITOR;
  delete process.env.OPENROUTER_API_KEY;
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await rm(shimDir, { recursive: true, force: true });
});

describe("resolveAuditor — Jev is the only classifier", () => {
  it("no key → absent, vendor none", async () => {
    const a = resolveAuditor();
    expect(a.tier).toBe("absent");
    expect(a.vendor).toBe("none");
    await expect(a.invoke({ turn: { userRequest: "", finalMessage: "", evidence: "" }, spans: [] })).rejects.toThrow(/jev did not run/i);
  });

  it("TYPESAFE_API_KEY present → jev, even with coding-agent CLIs on PATH", async () => {
    process.env.TYPESAFE_API_KEY = "sk-test";
    const a = resolveAuditor();
    expect(a.vendor).toBe("jev");
    expect(a.tier).toBe("pre-gathered");
    expect(a.model).toBe(JEV_MODEL);
  });

  it("VS_AUDITOR is not a selector — missing key still means Jev did not run", async () => {
    process.env.VS_AUDITOR = "codex";
    const a = resolveAuditor();
    expect(a.tier).toBe("absent");
    expect(a.vendor).toBe("none");
  });
});

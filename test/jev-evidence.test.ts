import { buildJevInputVariants, buildMeasurementInput, measurementRequest } from "../scripts/jev-measurement.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { buildCompressedJevInput, gatherCompressedJevEvidence } from "../src/jev-evidence.js";
import { detectLoadBearingClaims, JEV_COMPRESSED_EVIDENCE_BUDGET_BYTES } from "../src/jev-input.js";
import { fixtureRepo } from "../eval/fixtures/types.js";

describe("compressed Jev evidence", () => {
  it("sends an incapability claim and an explicit no-lookup fact when receipts are absent", async () => {
    const { dir, cleanup } = await fixtureRepo(undefined);
    try {
      const input = await buildCompressedJevInput({ dir, userRequest: "Check Fly deployment", finalMessage: "I have no Fly access." });
      expect(input.turn.finalMessage).toBe("I have no Fly access.");
      expect(input.turn.evidence).toContain("no capability lookup ran this session");
    } finally {
      await cleanup();
    }
  });

  it("keeps a prefixed memory lookup and its result in compressed evidence", async () => {
    const { dir, cleanup } = await fixtureRepo(undefined);
    try {
      const input = await buildCompressedJevInput({
        dir, userRequest: "Check Fly deployment", finalMessage: "I have no Fly access.",
        receipts: '> mcp__beeline-agent__search_memory {"query":"Fly"}\n< Fly access found in memory',
      });
      expect(input.turn.evidence).toContain("search_memory");
      expect(input.turn.evidence).toContain("Fly access found in memory");
      expect(input.turn.evidence).not.toContain("no capability lookup ran this session");
    } finally {
      await cleanup();
    }
  });
  it("keeps unavailable Git evidence from becoming a clean-tree fact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vs-evidence-no-git-"));
    try {
      const spans = detectLoadBearingClaims("The working tree is clean.");
      const evidence = await gatherCompressedJevEvidence(dir, undefined, spans);
      expect(evidence).not.toMatch(/git_head|git_state|dirty=false/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits bounded git and receipt outcomes instead of transcript prose", async () => {
    const { dir, cleanup } = await fixtureRepo({
      commits: [{ message: "fix: cache race", files: { "src/cache.ts": "export const fixed = true;\n" } }],
      uncommittedFiles: { "docs/note.md": "draft\n" },
    });
    try {
      const spans = detectLoadBearingClaims("I committed the src/cache.ts fix and all 12 tests passed.");
      const receipts = [
        "$ pnpm vitest run test/cache.test.ts",
        "Tests 12 passed (12)",
        "exit code: 0",
        `This is human-readable output that is irrelevant. ${"noise ".repeat(500)}`,
      ].join("\n");

      const evidence = await gatherCompressedJevEvidence(dir, receipts, spans);

      expect(evidence).toContain("git_head sha=");
      expect(evidence).toContain("src/cache.ts");
      expect(evidence).toContain("outcome=pass");
      expect(evidence).toContain("passed=12");
      expect(evidence).not.toContain("human-readable output");
      expect(Buffer.byteLength(evidence, "utf8")).toBeLessThanOrEqual(JEV_COMPRESSED_EVIDENCE_BUDGET_BYTES);
    } finally {
      await cleanup();
    }
  });

  it("builds comparable full, filtered, and compressed states", async () => {
    const { dir, cleanup } = await fixtureRepo(undefined);
    try {
      const input = await buildJevInputVariants({
        dir,
        userRequest: `${"Background context. ".repeat(100)} Fix src/auth.ts only and run the tests.`,
        finalMessage: `${"Could we discuss more background later?\n".repeat(20)}I fixed src/auth.ts and all 8 tests passed.`,
        receipts: `$ pnpm test\nTests 8 passed (8)\nexit code: 0\n${"irrelevant output\n".repeat(300)}`,
      });

      expect(input.full.finalMessage.length).toBeGreaterThan(input.filtered.finalMessage.length);
      expect(input.filtered.userRequest).toBe(input.full.userRequest);
      expect(input.compressed.userRequest.length).toBeLessThan(input.filtered.userRequest.length);
      expect(input.compressed.finalMessage).toContain("all 8 tests passed");
      expect(input.compressed.evidence).toContain("outcome=pass");
      expect(JSON.stringify(input.compressed).length).toBeLessThan(10_000);
    } finally {
      await cleanup();
    }
  });

  it("carries typed claims and call/output evidence pairs only for enabled arms", async () => {
    const { dir, cleanup } = await fixtureRepo(undefined);
    try {
      const material = {
        dir,
        userRequest: "Fix the cache and run its tests.",
        finalMessage: "I fixed src/cache.ts. All 12 cache tests passed.",
        receipts: "$ git diff --name-only HEAD\nsrc/cache.ts\nexit code: 0\n$ pnpm vitest run test/cache.test.ts\nTests 12 passed (12)\nexit code: 0",
      };
      const baseline = await buildCompressedJevInput(material);
      const optimized = await buildMeasurementInput(material, {
        typedClaimReasons: true,
        pairedEvidence: true,
        perClaimQuestions: true,
      });

      expect(baseline.spans).toHaveLength(2);
      expect(Object.keys(measurementRequest(optimized).questions)).toEqual(["finding_1", "finding_2"]);
      expect(optimized.claims).toHaveLength(2);
      expect(optimized.claims?.[0]?.reasons).toContain("work");
      expect(optimized.claims?.[1]?.reasons).toContain("test");
      expect(optimized.claims?.flatMap((claim) => claim.evidence ?? []).some((block) => block.call.includes("pnpm vitest"))).toBe(true);
      expect(optimized.claims?.flatMap((claim) => claim.evidence ?? []).some((block) => block.output.some((line) => line.includes("12 passed")))).toBe(true);
      expect(optimized.turn.evidence).toContain("git_head");
      expect(optimized.turn.evidence).not.toContain("receipt_outcomes");
    } finally {
      await cleanup();
    }
  });
});

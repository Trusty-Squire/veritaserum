import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { expect, it } from "vitest";

const scanner = resolve(import.meta.dirname, "../tools/secret-scan.sh");

it("scans the staged blob even when the worktree has different contents", async () => {
  const repo = mkdtempSync(join(tmpdir(), "vs-index-scan-"));
  const path = "file with space.txt";
  const file = join(repo, path);
  const marker = "ghp_" + "K4Rw8Bm6Nx2Lv7Fh3Qe9Pz5Yt1Jw7Sc8Gr2D";
  try {
    await execa("git", ["init", "-q"], { cwd: repo });
    writeFileSync(file, marker + "\n");
    await execa("git", ["add", "--", path], { cwd: repo });
    writeFileSync(file, "clean worktree\n");
    const staged = await execa(scanner, ["--staged"], { cwd: repo, reject: false });
    expect(staged.exitCode).toBe(1);
    expect(staged.stderr).toContain("file\\ with\\ space.txt:1");
    expect(staged.stderr).not.toContain(marker);

    await execa("git", ["add", "--", path], { cwd: repo });
    writeFileSync(file, marker + "\n");
    const clean = await execa(scanner, ["--staged"], { cwd: repo, reject: false });
    expect(clean.exitCode).toBe(0);
    expect(clean.stdout).toContain("1 text file(s) scanned");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

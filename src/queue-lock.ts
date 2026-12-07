import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function isAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockOwner(lock: string): { pid: number; name?: string } {
  try {
    const name = readdirSync(lock)[0];
    return { pid: Number(name?.split("-")[0]), name };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOTDIR") {
      try {
        // Persistent installations and controlled probes can hold a legacy PID file.
        return { pid: Number(readFileSync(lock, "utf8").trim()) };
      } catch (readError) {
        if (!["ENOENT", "EISDIR"].includes((readError as NodeJS.ErrnoException).code ?? "")) throw readError;
      }
    } else if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
    return { pid: NaN };
  }
}

export function hasQueueOwner(qdir: string): boolean {
  return isAlive(lockOwner(join(qdir, ".lock")).pid);
}

function removeOwner(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if (!["ENOENT", "EISDIR", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
}

function removeEmptyLock(path: string): void {
  try {
    rmdirSync(path);
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
}

/** An acquired lock always appears as a nonempty directory. Cleanup can
 * unlink only the observed generation, and can remove only an empty lock. */
export function acquireQueue(qdir: string): (() => void) | undefined {
  const lock = join(qdir, ".lock");
  const previous = lockOwner(lock);
  if (isAlive(previous.pid)) return;
  removeOwner(previous.name ? join(lock, previous.name) : lock);
  removeEmptyLock(lock);

  const name = `${process.pid}-${randomUUID()}`;
  const candidate = join(qdir, `.lock-${name}`);
  mkdirSync(candidate);
  try {
    writeFileSync(join(candidate, name), "");
    try {
      renameSync(candidate, lock);
    } catch (err) {
      if (["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return;
      throw err;
    }
    return () => {
      removeOwner(join(lock, name));
      removeEmptyLock(lock);
    };
  } finally {
    removeOwner(join(candidate, name));
    removeEmptyLock(candidate);
  }
}

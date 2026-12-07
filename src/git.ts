/**
 * Parse `git status --porcelain=v1 -z` output into entries. Rename/copy records
 * carry a SECOND NUL-separated field (the origin path) — a plain NUL split would
 * misread that field as a standalone status record with no prefix.
 */
export function porcelainStatusEntries(stdout: string): { status: string; path: string; origin?: string }[] {
  const fields = stdout.split("\0");
  const entries: { status: string; path: string; origin?: string }[] = [];
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    const hasPrefix = record.length > 3 && record[2] === " ";
    const status = hasPrefix ? record.slice(0, 2) : "";
    const path = hasPrefix ? record.slice(3) : record;
    const entry: { status: string; path: string; origin?: string } = { status, path };
    if (/[RC]/.test(status)) {
      const origin = fields[++i];
      if (origin) entry.origin = origin;
    }
    entries.push(entry);
  }
  return entries;
}

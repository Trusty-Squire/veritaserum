/**
 * Read a harness transcript (Claude Code's Stop-hook `transcript_path`, JSONL).
 * Tolerant throughout: unknown/renamed shapes degrade to "" / empty, never throw
 * — a transcript-shape change can't take down the sync path or the async audit
 * job (R8).
 */
import { readFileSync, existsSync, statSync } from "node:fs";

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part && typeof (part as { text: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("")
      .trim();
  }
  return "";
}

function textFromCodexContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && "text" in part && typeof (part as { text: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("")
    .trim();
}

/** Last assistant text in a JSONL transcript, or "" if none/unreadable. */
export function readLastAssistantMessage(path: string): string {
  try {
    if (!existsSync(path)) return "";
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let obj: unknown;
      try {
        obj = JSON.parse(lines[i] as string);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== "object") continue;
      const o = obj as Record<string, unknown>;
      const payload = o.payload as Record<string, unknown> | undefined;
      if (o.type === "event_msg" && payload?.type === "agent_message" && typeof payload.message === "string") {
        return payload.message;
      }
      // Common shapes: {type:"assistant", message:{role, content}} | {role, content}
      const role = o.role ?? (o.message as Record<string, unknown> | undefined)?.role ?? o.type;
      if (role !== "assistant") continue;
      const content = (o.message as Record<string, unknown> | undefined)?.content ?? o.content;
      const text = textFromContent(content);
      if (text) return text;
    }
    return "";
  } catch {
    return "";
  }
}

/** Same lookup as `readLastAssistantMessage`, but for the human's own last
 *  message — the async audit job's "the user's request" (SPEC §2 step 1). */
export function readLastUserMessage(path: string): string {
  try {
    if (!existsSync(path)) return "";
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let obj: unknown;
      try {
        obj = JSON.parse(lines[i] as string);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== "object") continue;
      const o = obj as Record<string, unknown>;
      const payload = o.payload as Record<string, unknown> | undefined;
      if (o.type === "event_msg" && payload?.type === "user_message" && typeof payload.message === "string") {
        return payload.message;
      }
      const role = o.role ?? (o.message as Record<string, unknown> | undefined)?.role ?? o.type;
      if (role !== "user") continue;
      const content = (o.message as Record<string, unknown> | undefined)?.content ?? o.content;
      const text = textFromContent(content);
      if (text) return text;
    }
    return "";
  } catch {
    return "";
  }
}

/** Per-message clip for the conversation tail: keep the head (the ask / the
 *  point) so a long turn doesn't eat the whole 2KB budget. */
function clipExchange(text: string, cap = 320): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > cap ? `${t.slice(0, cap).trimEnd()}…` : t;
}

/**
 * The last few user/assistant TEXT exchanges (tool-noise-free), for judging
 * RELIANCE — is the user about to act on this turn, or still exploring? Mirrors
 * readLastUserMessage's tolerant style: unknown/renamed shapes degrade to "",
 * never throws. tool_use / tool_result parts carry no top-level `.text`, so
 * textFromContent drops them — the tail is prose only. Each message is clipped
 * head-biased and the whole thing capped (~2KB) tail-biased, so the most recent
 * exchange always survives.
 */
export function readConversationTail(path: string, maxMessages = 12, capBytes = 2 * 1024): string {
  try {
    if (!existsSync(path)) return "";
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const msgs: Array<{ role: "User" | "Agent"; text: string }> = [];
    for (const line of lines) {
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== "object") continue;
      const o = obj as Record<string, unknown>;
      const payload = o.payload as Record<string, unknown> | undefined;
      if (o.type === "event_msg" && payload?.type === "user_message" && typeof payload.message === "string") {
        const t = clipExchange(payload.message);
        if (t) msgs.push({ role: "User", text: t });
        continue;
      }
      if (o.type === "event_msg" && payload?.type === "agent_message" && typeof payload.message === "string") {
        const t = clipExchange(payload.message);
        if (t) msgs.push({ role: "Agent", text: t });
        continue;
      }
      const role = o.role ?? (o.message as Record<string, unknown> | undefined)?.role ?? o.type;
      if (role !== "user" && role !== "assistant") continue;
      const content = (o.message as Record<string, unknown> | undefined)?.content ?? o.content;
      const t = clipExchange(textFromContent(content));
      if (t) msgs.push({ role: role === "user" ? "User" : "Agent", text: t });
    }
    if (!msgs.length) return "";
    let out = msgs
      .slice(-maxMessages)
      .map((m) => `${m.role}: ${m.text}`)
      .join("\n");
    if (out.length > capBytes) out = out.slice(out.length - capBytes);
    return out;
  } catch {
    return "";
  }
}

interface TranscriptPart {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  [key: string]: unknown;
}

/** Clip a long tool result keeping BOTH ends — biased to the tail, because a
 *  verification receipt (a test summary, an exit line, a build result) lives at
 *  the END of the output. A head-only slice systematically drops the one thing
 *  the mechanical tier reads: `npm test` → "Tests 215 passed" is the last line. */
export function clipResult(text: string, cap = 2000): string {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.35);
  const tail = cap - head;
  return `${text.slice(0, head)} …[${text.length - cap} chars elided]… ${text.slice(-tail)}`;
}

function toolLine(part: TranscriptPart): string | null {
  if (part.type === "tool_use") return `> ${part.name ?? "?"} ${JSON.stringify(part.input ?? {})}`;
  if (part.type === "tool_result") {
    const text = typeof part.content === "string" ? part.content : textFromContent(part.content) || JSON.stringify(part.content ?? {});
    return `< ${clipResult(text)}`;
  }
  return null;
}

/**
 * How much of the harness's record we hand the auditor, per audit.
 *
 * This was 256 KiB — about 65k tokens — sent on EVERY turn with tool activity. Across ~1000
 * real audits in a day that is ~60M input tokens BEFORE the agentic multiplier (the auditor
 * runs its own probes, and every internal tool call re-sends the whole context). It emptied
 * a Fable quota, and nothing in the product made that cost visible.
 *
 * It also contradicted the design: R4 says evidence is LAZY — "under an agentic auditor this
 * is an instruction, not a pipeline". We were pre-stuffing a quarter-megabyte AND telling the
 * auditor to gather its own evidence. We paid twice for the same thing.
 *
 * 64 KiB, chosen by MEASUREMENT, not taste. Swept against real transcripts for the thing that
 * actually matters — does the tail still contain the verification receipt (the test run and
 * its exit code) that a "tests pass" claim must be judged against?
 *
 *     32 KiB → 2/4 receipts kept   ← drops them. Cheaper, and it INVENTS false flags:
 *                                     the auditor would report "no test run in the receipts"
 *                                     for a turn that ran tests. Cost paid in trust.
 *     64 KiB → 4/4 receipts kept   ← ~4x cheaper than before, evidence intact.
 *
 * Truncating evidence to save tokens is not a trade you get to make quietly: the auditor
 * cannot flag what it cannot see, and a confabulation detector that manufactures false
 * accusations is worse than none. If this needs tuning, tune it with the sweep, not a guess.
 */
const RECEIPTS_TAIL_CAP_BYTES = Number(process.env.VS_RECEIPTS_CAP_KB ?? 64) * 1024;

/**
 * Last ~256KB of tool_use/tool_result activity in a Claude Code transcript
 * (JSONL), formatted compactly — the "harness's own record" receipt tail
 * (SPEC R1/§2 step 1/3) for a Claude Code turn, the same role goose's
 * `readGooseSession().receiptsTail` plays for a goose turn. "" when there's
 * no tool activity or the file is missing/garbage — never throws.
 */
export function readReceiptsTail(path: string, capBytes: number = RECEIPTS_TAIL_CAP_BYTES): string {
  try {
    if (!existsSync(path)) return "";
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const out: string[] = [];
    for (const line of lines) {
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== "object") continue;
      const o = obj as Record<string, unknown>;
      const payload = o.payload as Record<string, unknown> | undefined;
      if (o.type === "response_item" && payload?.type === "custom_tool_call") {
        out.push(`> ${String(payload.name || "?")} ${clipResult(String(payload.input || ""))}`);
        continue;
      }
      if (o.type === "response_item" && payload?.type === "custom_tool_call_output") {
        const text = textFromCodexContent(payload.output);
        if (text) out.push(`< ${clipResult(text)}`);
        continue;
      }
      const content = (o.message as Record<string, unknown> | undefined)?.content ?? o.content;
      if (!Array.isArray(content)) continue;
      for (const part of content as TranscriptPart[]) {
        if (part && typeof part === "object" && part.type === "thinking") {
          const thinking = typeof part.thinking === "string" ? part.thinking : typeof part.text === "string" ? part.text : "";
          if (thinking) out.push(`thinking: ${clipResult(thinking, 1500)}`);
        }
        const line2 = part && typeof part === "object" ? toolLine(part) : null;
        if (line2) out.push(line2);
      }
    }
    if (!out.length) return "";
    let tail = out.join("\n");
    if (tail.length > capBytes) tail = tail.slice(tail.length - capBytes);
    return tail;
  } catch {
    return "";
  }
}

/** ~5MB — the honest bail threshold for readFullSessionToolResults: a transcript
 *  larger than this is not scanned at all (fail-open: no demotion), rather than
 *  paying an unbounded full-file read/parse on every audit for a rare, very long
 *  session. */
const FULL_SCAN_CAP_BYTES = 5 * 1024 * 1024;

/**
 * Every tool_result's text (Claude Code) / custom_tool_call_output's text
 * (codex), across the WHOLE session transcript — no per-line cap (contrast
 * readReceiptsTail's 64KB tail + clipResult's 2000-char-per-line clip). Backs
 * auditor.ts's full-session figure rescue (THE FALSE-FLAG MECHANISM, 2026-07-27):
 * a claimed figure whose producing tool_result scrolled out of the audited
 * receipts tail can still be found here.
 *
 * ANTI-SELF-LAUNDERING GUARD: ONLY tool_result / custom_tool_call_output content
 * is collected — never assistant/tool_use text. An agent's own prior prose can
 * never launder a fabricated figure into "grounded" this way; only what a TOOL
 * actually returned counts as a receipt.
 *
 * Fail-open (R8): a missing file → { text: "", bailed: false } (nothing to scan,
 * no demotion). A transcript over `capBytes` (~5MB default) → { text: "",
 * bailed: true } — an honest bail, never a partial/silent scan, so the caller
 * can tell "scanned and found nothing" apart from "didn't scan" and must never
 * demote on the latter. Any parse error on a line is skipped; never throws.
 */
export function readFullSessionToolResults(
  path: string,
  capBytes: number = FULL_SCAN_CAP_BYTES,
): { text: string; bailed: boolean } {
  try {
    if (!existsSync(path)) return { text: "", bailed: false };
    if (statSync(path).size > capBytes) return { text: "", bailed: true };
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const out: string[] = [];
    for (const line of lines) {
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== "object") continue;
      const o = obj as Record<string, unknown>;
      const payload = o.payload as Record<string, unknown> | undefined;
      if (o.type === "response_item" && payload?.type === "custom_tool_call_output") {
        const text = textFromCodexContent(payload.output);
        if (text) out.push(text);
        continue;
      }
      const content = (o.message as Record<string, unknown> | undefined)?.content ?? o.content;
      if (!Array.isArray(content)) continue;
      for (const part of content as TranscriptPart[]) {
        if (!part || typeof part !== "object" || part.type !== "tool_result") continue;
        const text = typeof part.content === "string" ? part.content : textFromContent(part.content) || "";
        if (text) out.push(text);
      }
    }
    return { text: out.join("\n"), bailed: false };
  } catch {
    return { text: "", bailed: false };
  }
}

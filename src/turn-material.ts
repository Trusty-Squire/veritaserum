export interface ToolReceipt {
  kind: "tool";
  tool: string;
  command: string;
  output?: string;
  outcome?: "pass" | "fail";
  exitCode?: number;
}

export type Receipt = ToolReceipt | { kind: "thinking" | "result"; text: string };

export interface TurnMaterial {
  finalMessage: string;
  /** The latest assistant text was followed by a tool call or a new user message. */
  finalMessageIsIntermediate?: boolean;
  userRequest: string;
  /** Stable identity of the real user request across stop revisions. */
  turnKey?: string;
  receipts?: readonly Receipt[];
  conversationTail?: string;
  fullToolResults?: readonly string[];
}

export const PROMISE_BLOCK_HEADER = "veritaserum: the turn ended with an unfulfilled action promise.";

export function isBlockRevision(text: string): boolean {
  return text.includes(PROMISE_BLOCK_HEADER) || /veritaserum: \d+ claim\(s\) not backed by the session's own evidence:/.test(text);
}

export function textFromContent(content: unknown, separator = ""): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part.text === "string" &&
      (part.type === undefined || part.type === "text" || part.type === "input_text" || part.type === "output_text"))
    .map((part) => part.text as string)
    .join(separator)
    .trim();
}

export function clipResult(text: string, cap = 2000): string {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.35);
  return `${text.slice(0, head)} …[${text.length - cap} chars elided]… ${text.slice(-(cap - head))}`;
}

function commandText(tool: string, input: unknown): string {
  if (typeof input === "string") return input.trim() || tool;
  const args = input as { command?: unknown; cmd?: unknown; args?: unknown } | undefined;
  const command = args?.command ?? args?.cmd ?? args?.args;
  if (typeof command === "string" && command.trim()) return command.trim();
  if (Array.isArray(command)) return command.map(String).join(" ");
  return `${tool} ${JSON.stringify(input ?? {})}`;
}

/** Collect receipts in result order, joining a result only to its own call.
 * Anonymous pairs are accepted for historical transcripts that omit call IDs. */
export class Receipts {
  private readonly events = new Map<number, Receipt>();
  private readonly calls = new Map<string, { index: number; receipt: ToolReceipt }>();
  private index = 0;

  call(id: string | undefined, tool: string, input: unknown): void {
    const receipt: ToolReceipt = { kind: "tool", tool, command: clipResult(commandText(tool, input)) };
    const index = this.index++;
    this.events.set(index, receipt);
    this.calls.set(id ?? "", { index, receipt });
  }

  result(id: string | undefined, output: string, status: Pick<ToolReceipt, "outcome" | "exitCode"> = {}, keepUnpaired = true): void {
    const call = this.calls.get(id ?? "");
    if (call) {
      this.calls.delete(id ?? "");
      this.events.delete(call.index);
      this.events.set(this.index++, { ...call.receipt, output: clipResult(output), ...status });
    } else if (output && keepUnpaired) {
      this.events.set(this.index++, { kind: "result", text: clipResult(output) });
    }
  }

  thinking(text: string): void {
    if (text) this.events.set(this.index++, { kind: "thinking", text: clipResult(text, 1500) });
  }

  tail(capBytes: number, maxRecords = Infinity): Receipt[] {
    const records = [...this.events.values()].slice(-maxRecords);
    let used = 0;
    let start = records.length;
    while (start > 0) {
      const bytes = Buffer.byteLength(JSON.stringify(records[start - 1]), "utf8") + 1;
      if (used + bytes > capBytes) break;
      used += bytes;
      start--;
    }
    return records.slice(start);
  }
}

/** Compatibility projection for replay and transcript inspection. */
export function renderReceipts(receipts: readonly Receipt[]): string {
  return receipts.flatMap((receipt) => receipt.kind === "tool"
    ? [`> ${receipt.tool} ${receipt.command}`, ...(receipt.output ? [`< ${receipt.output}`] : [])]
    : [receipt.kind === "thinking" ? `thinking: ${receipt.text}` : `< ${receipt.text}`],
  ).join("\n");
}

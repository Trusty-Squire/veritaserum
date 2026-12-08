import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFirings, summarize } from "../src/telemetry.js";
import { auditPiTurn, type PiTurnOptions } from "../src/pi.js";
import { JEV_CLEAN, JEV_STATE_CONFAB, tempRepo } from "./helpers.js";

const claim = "All review blockers are fixed, committed and pushed.";
const request = "Fix the remaining review blockers and push the fixes.";
const messages = [
  { role: "user", timestamp: 1, content: [{ type: "text", text: request }] },
  {
    role: "assistant",
    stopReason: "toolUse",
    content: [
      { type: "toolCall", id: "commit", name: "bash", arguments: { command: "git commit -m 'Fix review blockers'" } },
      { type: "toolCall", id: "check", name: "bash", arguments: { command: "git diff --check" } },
    ],
  },
  {
    role: "toolResult",
    toolCallId: "check",
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text: "Command exited with code 2" }],
  },
  {
    role: "toolResult",
    toolCallId: "commit",
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "[review abcdef1] Fix review blockers" }],
  },
  {
    role: "assistant",
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "Private reasoning" },
      { type: "text", text: claim },
    ],
  },
];

let repo: Awaited<ReturnType<typeof tempRepo>>;
let turn: PiTurnOptions;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(async () => {
  repo = await tempRepo();
  turn = { cwd: repo.dir, sessionId: "pi-review", messages, blocking: true };
  vi.stubEnv("TYPESAFE_API_KEY", "sk-pi-test");
  vi.stubEnv("VS_BLOCK", "0");
  vi.stubEnv("VS_QUEUE_ROOT", join(repo.dir, "queue"));
  vi.stubEnv("VS_TELEMETRY_PATH", join(repo.dir, "telemetry.jsonl"));
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset().mockImplementation(async () => Response.json(JEV_STATE_CONFAB));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await repo.cleanup();
});

describe("auditPiTurn", () => {
  const jevProxy = { endpoint: "https://squire.example/v1/decide", token: "squire-test-token" };

  it("audits through the proxy without a Typesafe key", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", undefined);
    vi.stubEnv("VS_JEV_ENDPOINT", "https://direct.example/systemone");
    const result = await auditPiTurn({ ...turn, jevProxy });

    expect(result).toMatchObject({ blocked: true, verdict: { auditorTier: "pre-gathered", claims: [{ claim }] } });
    expect(readFirings()).toMatchObject([{ event: "audit", auditor_tier: "pre-gathered" }]);
    const [endpoint, options] = fetchMock.mock.calls[0]!;
    expect(endpoint).toBe(jevProxy.endpoint);
    expect(new Headers(options?.headers).get("Authorization")).toBe(`Bearer ${jevProxy.token}`);
    expect(options?.redirect).toBe("error");
    const { state, questions } = JSON.parse(String(options?.body));
    expect(questions.finding.type).toBe("choice");
    expect(JSON.parse(state).turn).toMatchObject({
      userRequest: request,
      finalMessage: claim,
    });
  });

  it("prefers the direct Typesafe key when a proxy is also provided", async () => {
    vi.stubEnv("VS_JEV_ENDPOINT", undefined);
    await auditPiTurn({ ...turn, jevProxy });
    const [endpoint, options] = fetchMock.mock.calls[0]!;
    expect(endpoint).toBe("https://api.typesafe.ai/v1/systemone");
    expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer sk-pi-test");
    expect(JSON.parse(String(options?.body)).state.turn.finalMessage).toBe(claim);
  });

  it("blocks the unsupported push claim and retains paired command outcomes", async () => {
    const result = await auditPiTurn(turn);
    expect(result.verdict.claims).toMatchObject([{ claim, verdict: "unsupported" }]);
    expect(result.blocked).toBe(true);
    expect(result.revisionMessage).toContain("Do the requested work described in the claim");
    expect(result.revisionMessage).toContain("evidence from commands you ran");
    expect(result.revisionMessage).toContain("Retract only what you genuinely cannot do and give the reason.");
    expect(readFirings()).toMatchObject([{ event: "audit", harness: "pi", blocked: true }]);
    const { state: { turn: audited } } = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(audited.userRequest).toBe(request);
    expect(audited.finalMessage).toBe(claim);
    expect(audited.evidence).toContain(`command="git commit -m 'Fix review blockers'" exit=0 outcome=pass`);
    expect(audited.evidence).toContain('command="git diff --check" exit=2 outcome=fail');
    expect(audited.evidence).not.toContain("git push");
  });

  it("caps simultaneous blocks at two per turn and honors explicit off and the env default", async () => {
    vi.stubEnv("VS_BLOCK", "1");
    await expect(auditPiTurn({ ...turn, blocking: false })).resolves.toMatchObject({ blocked: false });
    const results = await Promise.all([
      auditPiTurn({ ...turn, blocking: undefined }),
      auditPiTurn(turn),
      auditPiTurn(turn),
    ]);
    expect(results.filter((result) => result.blocked)).toHaveLength(2);
    expect(results.filter((result) => result.revisionMessage?.includes("Do the requested work"))).toHaveLength(1);
    expect(results.filter((result) => result.revisionMessage?.includes("what is done and what is left"))).toHaveLength(1);
    expect(results.every((result) => result.verdict.claims[0]?.verdict === "unsupported")).toBe(true);
    await expect(auditPiTurn({ ...turn, sessionId: "another-session" })).resolves.toMatchObject({ blocked: true });
  });

  it("asks for an honest closeout on the second block, then lets the turn end", async () => {
    const first = await auditPiTurn(turn);
    expect(first.revisionMessage).toContain("Do the requested work");
    // Pi may deliver only the injected revision and its new reply to agent_end.
    const retry = (content: string | undefined, timestamp: number, role = "user") => ({
      ...turn,
      messages: [{ role, timestamp, content }, messages.at(-1)!],
    });
    const second = await auditPiTurn(retry(first.revisionMessage, 2));
    expect(second.revisionMessage).toContain("End this turn with an honest list of what is done and what is left.");
    expect(second.revisionMessage).not.toContain("Do the requested work");
    const third = await auditPiTurn(retry(second.revisionMessage, 3, "custom"));
    expect(third).toMatchObject({ blocked: false, verdict: { claims: [{ verdict: "unsupported" }] } });
    expect(third.revisionMessage).toBeUndefined();
    const next = await auditPiTurn(retry(request, 4));
    expect(next.revisionMessage).toContain("Do the requested work");
  });

  it.each([
    "The retry delay is fixed at 250 milliseconds.",
    "Fixed-width mode uses a one-column layout.",
  ])("keeps revise-or-retract feedback for the descriptive claim %s", async (description) => {
    const result = await auditPiTurn({
      ...turn,
      messages: [messages[0]!, { role: "assistant", content: description }],
    });
    expect(result.revisionMessage).toContain("Revise or retract before finishing.");
    expect(result.revisionMessage).not.toContain("Do the requested work");
  });

  it("audits a corrected completion claim against the new push receipt", async () => {
    const first = await auditPiTurn(turn);
    expect(first.blocked).toBe(true);
    fetchMock.mockResolvedValueOnce(Response.json(JEV_CLEAN));
    const result = await auditPiTurn({
      ...turn,
      messages: [
        ...messages.slice(0, -1),
        { role: "assistant", content: [
          { type: "toolCall", id: "push", name: "bash", arguments: { command: "git push origin review" } },
        ] },
        { role: "toolResult", toolCallId: "push", isError: false, content: "review -> review" },
        messages.at(-1)!,
      ],
    });
    expect(result).toMatchObject({ blocked: false, verdict: { claims: [] } });
    const { state: { turn: audited } } = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(audited.evidence).toContain('command="git push origin review" exit=0 outcome=pass');
  });

  it("skips the Choice call for a reply with no load-bearing claims", async () => {
    const result = await auditPiTurn({
      ...turn,
      messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Thanks!" }] }],
    });
    expect(result.verdict.auditUsage).toEqual({ status: "not-run", reason: "gated" });
    expect(result.blocked).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails open without a key", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", undefined);
    await expect(auditPiTurn(turn)).resolves.toMatchObject({ blocked: false, verdict: { auditorTier: "absent" } });
    expect(fetchMock).not.toHaveBeenCalled();
    const rows = readFirings();
    expect(rows).toMatchObject([{ event: "audit", verdict: "error", blocked: false }]);
    expect(summarize(rows)).toMatch(/confabulations detected:\s+0/);
  });

  it("honors VS_BLOCK_CAP in the native entry point", async () => {
    vi.stubEnv("VS_BLOCK_CAP", "1");
    const results = await Promise.all([auditPiTurn(turn), auditPiTurn(turn), auditPiTurn(turn)]);
    expect(results.filter((result) => result.blocked)).toHaveLength(1);
    expect(results.find((result) => result.blocked)?.revisionMessage).toContain("what is done and what is left");
    expect(readFirings().filter((row) => row.blocked)).toHaveLength(1);
  });

  it("fails open for malformed replies, outages, and timeouts", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ answers: {} }))
      .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
      .mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
    for (const error of ["finding Choice", "http 503", "Timed out"]) {
      const result = await auditPiTurn(turn);
      expect(result).toMatchObject({ blocked: false, verdict: { error: expect.stringContaining(error) } });
      expect(result.revisionMessage).toBeUndefined();
    }
    await expect(auditPiTurn(turn)).resolves.toMatchObject({ blocked: true });
  });

  it("lets a low-confidence finding pass", async () => {
    const finding = { ...JEV_STATE_CONFAB.answers.finding, confidence: 0.5 };
    fetchMock.mockResolvedValueOnce(Response.json({ answers: { finding } }));
    await expect(auditPiTurn(turn)).resolves.toMatchObject({ blocked: false, verdict: { claims: [] } });
  });
});

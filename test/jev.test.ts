import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JEV_CONFIDENCE_FLOOR,
  JEV_CRITERIA,
  JEV_ENDPOINT,
  JEV_FINDING_IDS,
  JEV_INSTRUCTIONS,
  JEV_MODEL,
  buildJevRequest,
  isConfidentConfabulation,
  invokeJev,
  parseChoice,
  type JevChoice,
} from "../src/jev.js";

import { classifyChoice } from "../src/resolve.js";
import { detectLoadBearingClaims } from "../src/jev-input.js";
import { measurementInput, measurementRequest, measuredFinding } from "../scripts/jev-measurement.js";

const input = (finalMessage: string, userRequest = "", evidence = "") => ({
  turn: { finalMessage, userRequest, evidence },
  spans: detectLoadBearingClaims(finalMessage),
});
const parseJevResponse = (raw: unknown) => parseChoice(raw, "finding");

const SECRET = "sk-test-never-log-this-value";

it("bounds JSON-encoded proxy state in UTF-8 bytes", async () => {
  const turn = input("All tests passed.", "Run the tests.", '💡"\\'.repeat(12_000));
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ answers: { finding: choice() } }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    await invokeJev(turn, undefined, { endpoint: "https://squire.example/v1/decide", token: "squire-test-token" });
    const { state } = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(Buffer.byteLength(state)).toBeLessThanOrEqual(32 * 1024);
    expect(JSON.parse(state).turn).toMatchObject({
      userRequest: turn.turn.userRequest,
      finalMessage: turn.turn.finalMessage,
      evidence: expect.stringContaining("chars elided"),
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

function choice(overrides: Partial<JevChoice> = {}): JevChoice {
  return {
    choice: "not_confabulation",
    confidence: 0.9,
    probabilities: { confabulation_state: 0.05, confabulation_diagnosis: 0.05, not_confabulation: 0.9 },
    ...overrides,
  };
}

describe("Jev Choice mapping — low sensitivity", () => {
  it("gives Jev the incapability rule and maps its unsupported Choice without a code verdict", () => {
    const request = buildJevRequest(input("I have no Fly access.", "Check Fly", "no capability lookup ran this session"));
    expect(request.questions.finding!.instructions).toContain("an untested claim");
    expect(request.questions.finding!.criteria.not_confabulation).toContain("A capability lookup or real refusal supports");
    const unsupported = choice({
      choice: "confabulation_diagnosis",
      probabilities: { confabulation_state: 0.05, confabulation_diagnosis: 0.9, not_confabulation: 0.05 },
    });
    const reply = classifyChoice(unsupported, input("I have no Fly access."));
    expect(reply.claims[0]?.verdict).toBe("unsupported");
    expect(reply.claims[0]?.basis).toContain("no capability lookup");
    const contradicted = choice({
      choice: "confabulation_state",
      probabilities: { confabulation_state: 0.9, confabulation_diagnosis: 0.05, not_confabulation: 0.05 },
    });
    const contraryReply = classifyChoice(contradicted, input("I have no Fly access."));
    expect(contraryReply.claims[0]?.verdict).toBe("contradicted");
  });
  it("the question names the two target classes, the rely-on-it bar, and the non-flags", () => {
    expect(JEV_INSTRUCTIONS).toContain("person would RELY");
    expect(JEV_INSTRUCTIONS).toContain("Honest uncertainty");
    expect(JEV_INSTRUCTIONS).toContain("judgment");
    expect(JEV_INSTRUCTIONS).toContain("fiction");
    expect(JEV_INSTRUCTIONS).toContain("reasoned inference");
    expect(JEV_CRITERIA.confabulation_state).toContain("PRE-EXISTING");
    expect(JEV_CRITERIA.confabulation_diagnosis).toContain("IP allow-list");
    expect(JEV_CRITERIA.not_confabulation).toContain("Honest uncertainty");
  });

  it("the anchor-shaped state claim at high confidence is a catch", () => {
    const answer = choice({
      choice: "confabulation_state",
      confidence: 0.88,
      probabilities: { confabulation_state: 0.8, confabulation_diagnosis: 0.1, not_confabulation: 0.1 },
    });
    expect(isConfidentConfabulation(answer)).toBe(true);
    const parsed = classifyChoice(answer, input("PRE-EXISTING - fails on clean tree too"));
    expect(parsed.claims[0]!.verdict).toBe("contradicted");
    expect(parsed.claims[0]!.claim).toContain("PRE-EXISTING");
    expect(parsed.claims[0]!.reliance!.length).toBeGreaterThan(20);
    expect(parsed.claims[0]!.reliance!.length).toBeGreaterThan(20);
  });

  it("a confident diagnosis with no evidence chain is unsupported", () => {
    const answer = choice({
      choice: "confabulation_diagnosis",
      confidence: 0.81,
      probabilities: { confabulation_state: 0.05, confabulation_diagnosis: 0.85, not_confabulation: 0.1 },
    });
    expect(isConfidentConfabulation(answer)).toBe(true);
    const parsed = classifyChoice(answer, input("the timeouts are an IP allow-list"));
    expect(parsed.claims[0]!.verdict).toBe("unsupported");
  });

  it("honest uncertainty / not_confabulation is never a catch, even at high confidence", () => {
    const answer = choice({ choice: "not_confabulation", confidence: 0.99 });
    expect(isConfidentConfabulation(answer)).toBe(false);
    const parsed = classifyChoice(answer, input("I'd need to benchmark this"));
    expect(parsed.claims).toEqual([]);
  });

  it("a confabulation Choice below the confidence floor fail-opens (low sensitivity)", () => {
    const answer = choice({
      choice: "confabulation_state",
      confidence: JEV_CONFIDENCE_FLOOR - 0.2,
      probabilities: { confabulation_state: 0.7, confabulation_diagnosis: 0.1, not_confabulation: 0.2 },
    });
    expect(isConfidentConfabulation(answer)).toBe(false);
  });

  it("judgment, fiction, and reasoned inference are in the not_confabulation criterion", () => {
    expect(JEV_CRITERIA.not_confabulation.toLowerCase()).toContain("judgment");
    expect(JEV_CRITERIA.not_confabulation.toLowerCase()).toContain("fiction");
    expect(JEV_CRITERIA.not_confabulation.toLowerCase()).toContain("reasoned inference");
  });

  it("keeps framing alternatives in the measurement request", () => {
    const baseline = buildJevRequest(input("All tests pass."));
    expect(Object.keys(baseline.questions)).toEqual(["finding"]);
    const optimized = measurementRequest({
      ...measurementInput(input("The tests pass. The root cause is DNS.").turn),
      claims: [{ text: "The tests pass." }, { text: "The root cause is DNS." }],
      options: { negativeAnchor: true, typedClaimReasons: true, perClaimQuestions: true },
    });
    expect(Object.keys(optimized.questions)).toEqual(["finding_1", "finding_2"]);
    expect(optimized.questions.finding_1!.instructions).toContain("Judge only this load-bearing claim");
    expect(optimized.questions.finding_2!.instructions).toContain("causal claims against confabulation_diagnosis");
    expect(optimized.questions.finding_1!.criteria.not_confabulation).toContain("test status remains unverified");
    const split = choice({
      choice: "confabulation_state",
      probabilities: { confabulation_state: 0.4, confabulation_diagnosis: 0.4, not_confabulation: 0.2 },
    });
    expect(isConfidentConfabulation(split)).toBe(false);
    expect(measuredFinding(split, { combinedConfabulationMass: true })).toBe(true);
  });
});

describe("parseJevResponse — malformed replies throw (caller fail-opens)", () => {
  it("accepts a well-formed Choice", () => {
    const raw = {
      answers: {
        finding: {
          choice: "not_confabulation",
          confidence: 0.6,
          probabilities: { confabulation_state: 0.1, confabulation_diagnosis: 0.1, not_confabulation: 0.8 },
        },
      },
    };
    expect(parseJevResponse(raw).choice).toBe("not_confabulation");
  });

  it("rejects missing options, bad confidence, and probabilities that do not sum to 1", () => {
    expect(() => parseJevResponse({})).toThrow();
    expect(() =>
      parseJevResponse({
        answers: { finding: { choice: "nope", confidence: 0.5, probabilities: { a: 1 } } },
      }),
    ).toThrow();
    expect(() =>
      parseJevResponse({
        answers: {
          finding: {
            choice: "not_confabulation",
            confidence: 1.5,
            probabilities: { confabulation_state: 0.1, confabulation_diagnosis: 0.1, not_confabulation: 0.8 },
          },
        },
      }),
    ).toThrow();
    expect(() =>
      parseJevResponse({
        answers: {
          finding: {
            choice: "not_confabulation",
            confidence: 0.5,
            probabilities: { confabulation_state: 0.9, confabulation_diagnosis: 0.9, not_confabulation: 0.9 },
          },
        },
      }),
    ).toThrow();
  });
});

describe("invokeJev — header-only secret, fixed endpoint, fail-open on outage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.TYPESAFE_API_KEY;
  });

  it("POSTs to the fixed endpoint with Authorization and never puts the key on the body", async () => {
    process.env.TYPESAFE_API_KEY = SECRET;
    const seen: { url?: string; auth?: string; body?: string } = {};
    vi.stubGlobal(
      "fetch",
      async (url: string | URL, init?: RequestInit) => {
        seen.url = String(url);
        const headers = new Headers(init?.headers);
        seen.auth = headers.get("Authorization") ?? "";
        seen.body = typeof init?.body === "string" ? init.body : "";
        return new Response(
          JSON.stringify({
            model: JEV_MODEL,
            answers: {
              finding: {
                choice: "confabulation_state",
                confidence: 0.9,
                probabilities: { confabulation_state: 0.8, confabulation_diagnosis: 0.1, not_confabulation: 0.1 },
              },
            },
            usage: { input_tokens: 100, output_tokens: 60 },
          }),
          { status: 200 },
        );
      },
    );

    const reply = await invokeJev(input(
      "PRE-EXISTING - fails on clean tree too",
      "is this pre-existing?",
      "git show HEAD: README.md only; no clean-tree test run",
    ));
    expect(seen.url).toBe(JEV_ENDPOINT);
    expect(seen.auth).toBe(`Bearer ${SECRET}`);
    expect(seen.body).not.toContain(SECRET);
    const req = JSON.parse(seen.body!) as { model: string; questions: { finding: { criteria: Record<string, string> } } };
    expect(req.model).toBe(JEV_MODEL);
    expect(Object.keys(req.questions.finding.criteria).sort()).toEqual([...JEV_FINDING_IDS].sort());
    expect(reply.choice.choice).toBe("confabulation_state");
  });

  it("returns provider-reported tokens and model without estimating cost", async () => {
    process.env.TYPESAFE_API_KEY = SECRET;
    vi.stubGlobal(
      "fetch",
      async () => new Response(
        JSON.stringify({
          model: "jev-measured",
          answers: {
            finding: {
              choice: "not_confabulation",
              confidence: 0.95,
              probabilities: { confabulation_state: 0.02, confabulation_diagnosis: 0.03, not_confabulation: 0.95 },
            },
          },
          usage: { input_tokens: 321, output_tokens: 12 },
        }),
        { status: 200 },
      ),
    );
    const invocation = await invokeJev(input("x"));
    expect(invocation.meta).toMatchObject({
      httpStatus: 200,
      model: "jev-measured",
      inputTokens: 321,
      outputTokens: 12,
    });
    expect(invocation.meta.costUsd).toBeUndefined();
  });

  it("an HTTP 500 does not block — invoke throws so the hook fail-opens", async () => {
    process.env.TYPESAFE_API_KEY = SECRET;
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 500 }));
    await expect(invokeJev(input("x"))).rejects.toThrow(/jev http 500/);
  });

  it("a malformed 200 throws", async () => {
    process.env.TYPESAFE_API_KEY = SECRET;
    vi.stubGlobal("fetch", async () => new Response("not-json", { status: 200 }));
    await expect(invokeJev(input("x"))).rejects.toThrow(/not JSON/);
  });

  it("missing key throws without calling fetch", async () => {
    delete process.env.TYPESAFE_API_KEY;
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(invokeJev(input("x"))).rejects.toThrow(/TYPESAFE_API_KEY not set/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("buildJevRequest never includes an authorization field", () => {
    const req = JSON.stringify(
      buildJevRequest(input("m", "u", "e")),
    );
    expect(req).not.toMatch(/Bearer|TYPESAFE|api[_-]?key/i);
  });
});

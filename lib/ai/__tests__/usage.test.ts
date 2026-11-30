import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { aiFailureKind, classifyAiError } from "@/lib/ai/usage";
import { topicStatus } from "@/lib/monitoring/status";
import type { RunRecord } from "@/lib/monitoring/types";

const apiError = (status: number, message: string) =>
  Anthropic.APIError.generate(status, { type: "error", error: { type: "x", message } }, message, new Headers());

describe("classifyAiError", () => {
  it("tells running out of credit apart from other bad requests", () => {
    expect(
      classifyAiError(apiError(400, "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.")),
    ).toBe("no_credit");
    expect(classifyAiError(apiError(400, "messages: field required"))).toBe("invalid_request");
  });

  it("classifies auth, rate limits, overload and network failures", () => {
    expect(classifyAiError(apiError(401, "invalid x-api-key"))).toBe("auth");
    expect(classifyAiError(apiError(429, "rate limited"))).toBe("rate_limited");
    expect(classifyAiError(apiError(529, "overloaded"))).toBe("overloaded");
    expect(classifyAiError(new Anthropic.APIConnectionError({ message: "socket hang up" }))).toBe("network");
    expect(classifyAiError(new Error("anything else"))).toBe("network");
  });

  it("treats a missing API key as auth (blocking), not a transient network error", () => {
    const missingKey = new Error(
      'Could not resolve authentication method. Expected one of apiKey, authToken, credentials, config, or profile to be set.',
    );
    expect(classifyAiError(missingKey)).toBe("auth");
    expect(aiFailureKind(missingKey)).toBe("auth");
    // Our own bugs are not AI failures.
    expect(aiFailureKind(new TypeError("cannot read properties of undefined"))).toBeNull();
    expect(aiFailureKind(apiError(429, "rate limited"))).toBe("rate_limited");
  });
});

describe("topicStatus after an AI failure", () => {
  const run = (overrides: Partial<RunRecord>): RunRecord => ({
    id: "r1",
    userId: "u1",
    mode: "scheduled",
    status: "failed",
    diagnostics: { topicOrder: ["t1"], topics: [] },
    batchId: null,
    error: null,
    createdAt: "2026-11-30T09:37:00Z",
    completedAt: "2026-11-30T09:37:00Z",
    ...overrides,
  });

  it("says papers were found but not read, never that the topic was quiet", () => {
    const s = topicStatus("t1", [
      run({
        error: "PaperPuffin's paper-reading service was unavailable, so new candidates were not assessed. They will be assessed in the next check.",
        diagnostics: { topicOrder: ["t1"], topics: [], aiFailure: { kind: "no_credit", count: 25 } },
      }),
    ]);
    expect(s.diagnosis?.state).toBe("failed");
    expect(s.diagnosis?.headline).toBe("Papers found but not read yet");
    expect(s.diagnosis?.detail).toContain("not assessed");
  });

  it("keeps the generic headline for failures that were not the AI service", () => {
    expect(topicStatus("t1", [run({ error: "boom" })]).diagnosis?.headline).toBe("Last check failed");
  });
});

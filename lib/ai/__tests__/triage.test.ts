import { describe, expect, it } from "vitest";
import { decide, inScreenAudit, storedTriage } from "@/lib/ai/triage";

const answer = (decision: "relevant" | "uncertain" | "not_relevant", model = "claude-haiku-5-5") => ({
  ok: true as const,
  decision,
  relevanceKind: decision === "not_relevant" ? ("superficial" as const) : ("mechanistic" as const),
  reason: "r",
  model,
});
const failure = (kind: "declined" | "malformed" | "rate_limited" | "no_credit") => ({ ok: false as const, kind });

describe("triage policy", () => {
  it("passes relevant and rules out not-relevant answers from the cheap model", () => {
    const pass = decide(answer("relevant"), null);
    expect(pass.ok && pass.verdict).toMatchObject({ pass: true, escalated: false, models: ["claude-haiku-5-5"] });
    const out = decide(answer("not_relevant"), null);
    expect(out.ok && out.verdict).toMatchObject({ pass: false, decision: "not_relevant" });
  });

  it("lets the stronger model decide when the cheap one is uncertain", () => {
    const ruledOut = decide(answer("uncertain"), answer("not_relevant", "claude-sonnet-5-5"));
    expect(ruledOut.ok && ruledOut.verdict).toMatchObject({
      pass: false,
      escalated: true,
      models: ["claude-haiku-5-5", "claude-sonnet-5-5"],
    });
  });

  it("without escalation, passes uncertain answers and fails open on technical errors", () => {
    const unsure = decide(answer("uncertain"), null);
    expect(unsure.ok && unsure.verdict).toMatchObject({ pass: true, decision: "uncertain", escalated: false, firstDecision: "uncertain" });
    expect(unsure.ok && unsure.verdict.failedOpen).toBeUndefined();
    const failed = decide(failure("malformed"), null);
    expect(failed.ok && failed.verdict).toMatchObject({ pass: true, escalated: false, failedOpen: "malformed" });
  });

  it("never passes a safety refusal on to another model", () => {
    const declined = decide(failure("declined"), null);
    expect(declined.ok && declined.verdict).toMatchObject({ pass: false, declined: true, escalated: false });
    expect(declined.ok && declined.verdict.failedOpen).toBeUndefined();
    // Even if a second answer exists, a first-model refusal is final.
    const withSecond = decide(failure("declined"), answer("relevant", "claude-sonnet-5-5"));
    expect(withSecond.ok && withSecond.verdict).toMatchObject({ pass: false, declined: true });
    // A refusal by the escalation model is final too.
    const second = decide(answer("uncertain"), failure("declined"));
    expect(second.ok && second.verdict).toMatchObject({ pass: false, declined: true });
    expect(declined.ok && storedTriage(declined.verdict)).toMatchObject({ declined: true });
  });

  it("passes a record the stronger model is still unsure about", () => {
    const unsure = decide(answer("uncertain"), answer("uncertain", "claude-sonnet-5-5"));
    expect(unsure.ok && unsure.verdict.pass).toBe(true);
  });

  it("escalates an unreadable answer, and fails open if the stronger model fails too", () => {
    const escalated = decide(failure("malformed"), answer("relevant", "claude-sonnet-5-5"));
    expect(escalated.ok && escalated.verdict).toMatchObject({ pass: true, escalated: true });
    const both = decide(failure("malformed"), failure("rate_limited"));
    expect(both.ok && both.verdict).toMatchObject({ pass: true, failedOpen: "rate_limited" });
  });

  it("stops on blocking failures instead of passing everything", () => {
    expect(decide(failure("no_credit"), null)).toEqual({ ok: false, kind: "no_credit" });
    expect(decide(answer("uncertain"), failure("no_credit"))).toEqual({ ok: false, kind: "no_credit" });
  });

  it("keeps the cheap model's own answer so escalation's effect can be measured", () => {
    const v = decide(answer("uncertain"), answer("not_relevant", "claude-sonnet-5-5"));
    expect(v.ok && storedTriage(v.verdict)).toMatchObject({ decision: "not_relevant", firstDecision: "uncertain", escalated: true });
    const failed = decide(failure("malformed"), answer("relevant", "claude-sonnet-5-5"));
    expect(failed.ok && failed.verdict.firstDecision).toBeNull();
  });
});

describe("escalation audit sample", () => {
  it("is deterministic per record and close to the requested rate", () => {
    const ids = Array.from({ length: 5000 }, (_, i) => `pmid-${40000000 + i * 7}`);
    const picked = ids.filter((id) => inScreenAudit(id, 0.1));
    expect(picked.length / ids.length).toBeGreaterThan(0.08);
    expect(picked.length / ids.length).toBeLessThan(0.12);
    expect(ids.filter((id) => inScreenAudit(id, 0.1))).toEqual(picked);
    expect(ids.some((id) => inScreenAudit(id, 0))).toBe(false);
  });
});

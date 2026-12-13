import { beforeEach, describe, expect, it, vi } from "vitest";

// The Anthropic client, replaced: each test queues the responses it returns.
const calls: Record<string, unknown>[] = [];
const queue: (Record<string, unknown> | Error)[] = [];
vi.mock("@anthropic-ai/sdk", async (orig) => {
  const actual = (await orig()) as { default: unknown };
  class Fake {
    messages = {
      create: async (params: Record<string, unknown>) => {
        calls.push(params);
        const next = queue.shift();
        if (!next) throw new Error("no response queued");
        if (next instanceof Error) throw next;
        return next;
      },
    };
    beta = { messages: { create: async () => Promise.reject(new Error("beta endpoint must not be used")) } };
  }
  return { ...actual, default: Object.assign(Fake, actual.default) };
});
const recorded: Record<string, unknown>[] = [];
vi.mock("@/lib/supabase/admin", () => ({
  db: () => ({
    from: () => ({
      insert: async (rows: Record<string, unknown>[]) => {
        recorded.push(...rows);
        return { error: null };
      },
    }),
  }),
}));

const { evaluateNow } = await import("@/lib/ai/evaluate");
const { splitLookback } = await import("@/lib/monitoring/plan");
const { profile, pub, topic } = await import("@/test/fixtures");

const usage = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const reply = (stop_reason: string, text = "{}") => ({ model: "claude-sonnet-5-5", stop_reason, content: text ? [{ type: "text", text }] : [], usage });
const t = topic({ profile: profile() });
const p = pub("pmid-1", "A paper");

beforeEach(() => {
  calls.length = 0;
  queue.length = 0;
  recorded.length = 0;
});

describe("assessment failure policy", () => {
  it("reports a safety refusal as declined, without retrying or naming another model", async () => {
    queue.push(reply("refusal", ""));
    const out = await evaluateNow([t], p, undefined, { workflow: "monitoring" });
    expect(out).toMatchObject({ ok: false, kind: "declined" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("fallbacks");
    expect(calls[0]).not.toHaveProperty("betas");
    expect(recorded).toMatchObject([{ status: "error", error_kind: "declined" }]);
  });

  it("retries an unreadable answer once on the same model, then reports it", async () => {
    queue.push(reply("end_turn", "not json"), reply("end_turn", "still not json"));
    const out = await evaluateNow([t], p, undefined, { workflow: "monitoring" });
    expect(out).toMatchObject({ ok: false, kind: "malformed" });
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((c) => c.model)).size).toBe(1);
  });

  it("does not retry after a refusal that follows an unreadable answer", async () => {
    queue.push(reply("max_tokens", "{"), reply("refusal", ""));
    const out = await evaluateNow([t], p, undefined, { workflow: "monitoring" });
    expect(out).toMatchObject({ ok: false, kind: "declined" });
    expect(calls).toHaveLength(2);
  });
});

describe("look-back split", () => {
  const c = (id: string, prefilter: number, decision?: string, audit = false) => ({
    id,
    prefilter,
    triage: decision ? { decision, ...(audit ? { audit: true } : {}) } : undefined,
  });

  it("assesses screen-relevant papers first, then uncertain, then audit samples; nothing is dropped", () => {
    const eligible = [
      c("u-high", 90, "uncertain"),
      c("r-low", 40, "relevant"),
      c("audit", 99, "not_relevant", true),
      c("r-high", 70, "relevant"),
      ...Array.from({ length: 10 }, (_, i) => c(`u${i}`, 50 - i, "uncertain")),
    ];
    const { now, later } = splitLookback(eligible, 10);
    expect(now.map((x) => x.id).slice(0, 3)).toEqual(["r-high", "r-low", "u-high"]);
    expect(now).toHaveLength(10);
    expect(later.at(-1)!.id).toBe("audit");
    expect(new Set([...now, ...later].map((x) => x.id))).toEqual(new Set(eligible.map((x) => x.id)));
  });

  it("assesses everything now when there are 10 or fewer", () => {
    const { now, later } = splitLookback([c("a", 50, "relevant"), c("b", 60, "uncertain")], 10);
    expect(now).toHaveLength(2);
    expect(later).toHaveLength(0);
  });
});

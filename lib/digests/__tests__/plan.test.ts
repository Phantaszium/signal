import { describe, expect, it } from "vitest";
import { NEUTRAL_PREFERENCE_WEIGHTS } from "@/lib/data/profile";
import {
  digestDue,
  digestWindow,
  selectDigestEntries,
  selectEarlierEntries,
  smartDecision,
  SMART_RULES,
  type DigestEntry,
} from "@/lib/digests/plan";
import type { ScoredPublication } from "@/lib/types";
import { item, pub, topic } from "@/test/fixtures";

const NOW = Date.parse("2026-11-15T10:30:00Z");
const DAY = 86_400_000;

describe("digestDue", () => {
  it("is never due for alerts-only or off", () => {
    expect(digestDue("important_only", null, NOW)).toBe(false);
    expect(digestDue("off", null, NOW)).toBe(false);
  });

  it("allows a little slack for cron timing", () => {
    expect(digestDue("daily", new Date(NOW - 23 * 3_600_000).toISOString(), NOW)).toBe(true);
    expect(digestDue("daily", new Date(NOW - 20 * 3_600_000).toISOString(), NOW)).toBe(false);
    expect(digestDue("weekly", new Date(NOW - 3 * DAY).toISOString(), NOW)).toBe(false);
  });
});

describe("smartDecision (content-triggered briefings)", () => {
  const HOUR = 3_600_000;
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const entry = (id: string, opts: { high?: boolean; foundAgo?: number; score?: number } = {}): DigestEntry => ({
    item: { publication: pub(id, id), signalScore: opts.score ?? 60 } as ScoredPublication,
    topicId: "t1",
    significance: "moderate",
    highPriority: Boolean(opts.high),
    evaluatedAt: ago(opts.foundAgo ?? DAY),
  });
  const base = {
    earlier: [] as DigestEntry[],
    lastDigestAt: ago(10 * DAY),
    lastStatusAt: null,
    accountCreatedAt: ago(20 * DAY),
    quietUpdates: true,
    now: NOW,
  };

  it("sends one paper worth reading first on its own", () => {
    const d = smartDecision({ ...base, unsent: [entry("a", { high: true })] });
    expect(d.kind).toBe("briefing");
    expect(d.kind === "briefing" && d.reason).toBe("high_priority");
  });

  it("does not send two briefings within a day, even for important findings", () => {
    const d = smartDecision({ ...base, lastDigestAt: ago(6 * HOUR), unsent: [entry("a", { high: true })] });
    expect(d.kind).toBe("wait");
  });

  it("allows a second important briefing in the same week (no weekly cap)", () => {
    const d = smartDecision({ ...base, lastDigestAt: ago(30 * HOUR), unsent: [entry("a", { high: true })] });
    expect(d.kind).toBe("briefing");
  });

  it("batches ordinary findings until a few have built up", () => {
    expect(smartDecision({ ...base, unsent: [entry("a"), entry("b")] }).kind).toBe("wait");
    const d = smartDecision({ ...base, unsent: [entry("a"), entry("b"), entry("c")] });
    expect(d.kind === "briefing" && d.reason).toBe("accumulated");
  });

  it("does not hold a lone useful finding forever", () => {
    const d = smartDecision({ ...base, unsent: [entry("a", { foundAgo: (SMART_RULES.maxWaitDays + 1) * DAY })] });
    expect(d.kind === "briefing" && d.reason).toBe("waited");
  });

  it("adds earlier work only to a briefing that is going out anyway", () => {
    const earlier = [entry("old1"), entry("old2"), entry("old3")];
    expect(smartDecision({ ...base, earlier, unsent: [] }).kind).not.toBe("briefing");
    const d = smartDecision({ ...base, earlier, unsent: [entry("a", { high: true })] });
    expect(d.kind === "briefing" && d.discover.map((e) => e.item.publication.id)).toEqual(["old1", "old2"]);
  });

  it("never sends an empty briefing; after a long quiet stretch it sends a status note instead", () => {
    const quiet = smartDecision({ ...base, lastDigestAt: ago(40 * DAY), accountCreatedAt: ago(60 * DAY), unsent: [] });
    expect(quiet.kind).toBe("status");
    const optedOut = smartDecision({ ...base, lastDigestAt: ago(40 * DAY), accountCreatedAt: ago(60 * DAY), quietUpdates: false, unsent: [] });
    expect(optedOut.kind).toBe("wait");
    const recentNote = smartDecision({ ...base, lastDigestAt: ago(40 * DAY), lastStatusAt: ago(5 * DAY), unsent: [] });
    expect(recentNote.kind).toBe("wait");
  });

  it("caps a briefing's size, best first; the rest wait for the next one", () => {
    const many = Array.from({ length: 12 }, (_, i) => entry(`p${i}`, { score: 50 + i }));
    const d = smartDecision({ ...base, unsent: many });
    expect(d.kind === "briefing" && d.entries.length).toBe(SMART_RULES.maxEntries);
    expect(d.kind === "briefing" && d.entries[0].item.publication.id).toBe("p11");
  });
});

describe("selectEarlierEntries", () => {
  it("picks relevant earlier work and skips what was sent or dismissed", () => {
    const old = (id: string, relevance: number) => {
      const i = item(id, relevance, { evaluatedAt: "2026-11-14T00:00:00Z" });
      return { ...i, publication: { ...i.publication, publishedAt: "2026-08-01" } };
    };
    const fresh = item("fresh", 80, { evaluatedAt: "2026-11-14T00:00:00Z" });
    const entries = selectEarlierEntries(
      [old("e1", 80), old("e2", 30), old("sent", 90), { ...fresh, publication: { ...fresh.publication, publishedAt: "2026-11-10" } }],
      [topic()],
      NEUTRAL_PREFERENCE_WEIGHTS,
      new Set(["sent"]),
    );
    expect(entries.map((e) => e.item.publication.id)).toEqual(["e1"]);
  });
});

describe("digestWindow", () => {
  it("covers the time since the last digest, at most two periods", () => {
    expect(digestWindow("weekly", new Date(NOW - 7 * DAY).toISOString(), NOW).start).toBe(NOW - 7 * DAY);
    expect(digestWindow("weekly", new Date(NOW - 60 * DAY).toISOString(), NOW).start).toBe(NOW - 14 * DAY);
    expect(digestWindow("daily", null, NOW).start).toBe(NOW - DAY);
  });
});

describe("selectDigestEntries", () => {
  const window = { start: NOW - 7 * DAY, end: NOW };
  const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

  it("includes only developments from the window that were not dismissed", () => {
    const entries = selectDigestEntries(
      [
        item("in", 80, { evaluatedAt: at(1) }),
        item("old", 90, { evaluatedAt: at(10) }),
        item("weak", 30, { evaluatedAt: at(1) }),
        item("dismissed", 90, { evaluatedAt: at(1) }),
        item("orphan", 90, { evaluatedAt: at(1), topicId: null }),
      ],
      [topic()],
      NEUTRAL_PREFERENCE_WEIGHTS,
      new Set(["dismissed"]),
      window,
    );
    expect(entries.map((e) => e.item.publication.id)).toEqual(["in"]);
  });

  it("returns nothing rather than padding a quiet period", () => {
    const entries = selectDigestEntries(
      [item("a", 35, { evaluatedAt: at(1) }), item("b", 20, { evaluatedAt: at(2) })],
      [topic()],
      NEUTRAL_PREFERENCE_WEIGHTS,
      new Set(),
      window,
    );
    expect(entries).toEqual([]);
  });

  it("puts high-priority developments first", () => {
    const entries = selectDigestEntries(
      [
        item("solid", 95, { evaluatedAt: at(1), scores: { novelty: 99, evidence: 99, strategic: 99 }, assessment: { significance: { level: "moderate", reason: "" } } }),
        item("major", 70, { evaluatedAt: at(1), assessment: { significance: { level: "major", reason: "" } } }),
      ],
      [topic()],
      NEUTRAL_PREFERENCE_WEIGHTS,
      new Set(),
      window,
    );
    expect(entries.map((e) => [e.item.publication.id, e.highPriority])).toEqual([
      ["solid", true],
      ["major", true],
    ]);
  });
});

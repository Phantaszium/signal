import { describe, expect, it } from "vitest";
import type { SearchStrategy } from "@/lib/discovery/angles";
import { cosine, rankRecord, tfidfSimilarities } from "@/lib/ranking/hybrid";
import type { TopicProfile } from "@/lib/types";
import { pub } from "@/test/fixtures";

const profile: TopicProfile = {
  program: "Hemoglobin Oxygenation",
  description: "How hemoglobin binds and releases oxygen; allosteric regulation by pH, CO2 and 2,3-BPG; molecular dynamics of mutations.",
  keywords: ["oxygen affinity", "Bohr effect", "allosteric regulation"],
  synonyms: ["2,3-BPG"],
  genes: ["HBB"],
  organisms: [],
  diseases: ["sickle cell disease"],
  techniques: ["molecular dynamics"],
  organizations: [],
  exclusions: ["veterinary"],
};

const strategy: SearchStrategy = {
  version: 1,
  profileHash: "x",
  origin: "ai",
  generatedAt: "2026-11-01T00:00:00Z",
  angles: [
    { id: "core", label: "Core", kind: "core", groups: [["hemoglobin"], ["oxygen affinity"]] },
    { id: "md", label: "Computational", kind: "method", groups: [["hemoglobin"], ["molecular dynamics"]] },
    { id: "scd", label: "Therapeutics", kind: "application", groups: [["sickle cell disease"], ["oxygen affinity"]] },
    { id: "explore", label: "Exploratory", kind: "exploratory", groups: [["hemoglobin"]] },
  ],
};
const ctx = { profile, strategy, sensitivity: "balanced" as const };

describe("rankRecord", () => {
  it("passes a record that satisfies a targeted angle and records which", () => {
    const r = rankRecord(pub("a", "Molecular dynamics of hemoglobin T-R transition", { abstract: "We simulate hemoglobin with molecular dynamics." }), ctx);
    expect(r.passes).toBe(true);
    expect(r.angles).toContain("md");
    expect(r.exploratory).toBe(false);
    expect(r.mode).toBe("lexical");
  });

  it("does not let raw keyword repetition dominate", () => {
    const once = rankRecord(pub("a", "Oxygen affinity of hemoglobin", { abstract: "Bohr effect." }), ctx);
    const spam = rankRecord(
      pub("b", "Oxygen affinity of hemoglobin", { abstract: "Bohr effect. ".repeat(40) + "oxygen affinity ".repeat(40) }),
      ctx,
    );
    expect(spam.score - once.score).toBeLessThanOrEqual(2);
  });

  it("ranks a semantically close record above a keyword-heavy distant one", () => {
    const close = rankRecord(pub("c", "Hemoglobin allostery revisited", { abstract: "Structural transitions of hemoglobin." }), ctx, {
      retrievedBy: ["explore"],
      semantic: { description: 0.7, angles: { core: 0.65 } },
    });
    const keywordy = rankRecord(
      pub("k", "Sickle cell disease registry", { abstract: "Sickle cell disease; oxygen affinity; HBB; 2,3-BPG mentioned in passing." }),
      ctx,
      { semantic: { description: 0.28, angles: { scd: 0.3 } } },
    );
    expect(close.passes).toBe(true);
    expect(close.score).toBeGreaterThan(keywordy.score);
  });

  it("admits an exploratory-only record only when it ranks well enough", () => {
    const weak = rankRecord(pub("w", "Hemoglobin levels in marathon runners"), ctx, {
      retrievedBy: ["explore"],
      semantic: { description: 0.25, angles: {} },
    });
    expect(weak.exploratory).toBe(true);
    expect(weak.passes).toBe(false);
  });

  it("applies exclusions", () => {
    const r = rankRecord(pub("v", "Hemoglobin oxygen affinity in veterinary patients"), ctx);
    expect(r.excludedBy).toBe("veterinary");
    expect(r.passes).toBe(false);
  });

  it("falls back to lexical similarity when embeddings are unavailable", () => {
    const r = rankRecord(pub("l", "Hemoglobin oxygen affinity and the Bohr effect"), ctx, { lexicalSimilarity: 0.2 });
    expect(r.mode).toBe("lexical");
    expect(r.components.semantic).toBeGreaterThan(0.5);
  });
});

describe("similarity helpers", () => {
  it("computes cosine and TF-IDF similarity", () => {
    expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
    const [near, far] = tfidfSimilarities("hemoglobin oxygen affinity", [
      "hemoglobin oxygen affinity measured",
      "soil bacteria nitrogen fixation",
    ]);
    expect(near).toBeGreaterThan(far);
  });
});

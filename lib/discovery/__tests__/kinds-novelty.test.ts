import { describe, expect, it } from "vitest";
import { evidenceCaveat, kindFromPubmedTypes, kindOf } from "@/lib/discovery/kinds";
import { freshness } from "@/lib/discovery/novelty";
import { pub } from "@/test/fixtures";

describe("kindFromPubmedTypes", () => {
  it("classifies by the most specific publication type", () => {
    expect(kindFromPubmedTypes(["Journal Article", "Review", "Systematic Review"])).toBe("systematic_review");
    expect(kindFromPubmedTypes(["Journal Article", "Meta-Analysis"])).toBe("systematic_review");
    expect(kindFromPubmedTypes(["Review"])).toBe("review");
    expect(kindFromPubmedTypes(["Published Erratum"])).toBe("correction");
    expect(kindFromPubmedTypes(["Journal Article", "Retracted Publication"])).toBe("retraction");
    expect(kindFromPubmedTypes(["Congress"])).toBe("conference");
    expect(kindFromPubmedTypes(["Preprint"])).toBe("preprint");
    expect(kindFromPubmedTypes(["Journal Article", "Randomized Controlled Trial"])).toBe("original_research");
    expect(kindFromPubmedTypes([])).toBe("original_research");
  });

  it("infers a kind for records stored before kinds existed, and gives caveats", () => {
    expect(kindOf({ type: "preprint", origin: "biorxiv" })).toBe("preprint");
    expect(kindOf({ type: "regulatory", origin: "fda" })).toBe("regulatory");
    expect(evidenceCaveat({ type: "preprint", origin: "biorxiv" })).toBe("Not peer reviewed yet.");
    expect(evidenceCaveat({ type: "journal", origin: "pubmed" })).toBeNull();
  });
});

describe("freshness", () => {
  it("calls a paper found soon after it appeared new", () => {
    expect(freshness(pub("a", "x", { publishedAt: "2026-11-20" }), "2026-11-29T09:00:00Z")).toBe("new");
  });

  it("calls a three-month-old paper found today earlier work, not new", () => {
    expect(freshness(pub("a", "x", { publishedAt: "2026-08-30" }), "2026-11-29T09:00:00Z")).toBe("earlier");
  });

  it("prefers the first-available date over an issue date", () => {
    // An issue date months away, but it entered PubMed last week.
    expect(freshness(pub("a", "x", { publishedAt: "2026-06-01", firstAvailableAt: "2026-11-24" }), "2026-11-29T09:00:00Z")).toBe("new");
  });

  it("calls an old trial with a recent update updated", () => {
    expect(
      freshness(pub("t", "x", { publishedAt: "2024-01-01", firstAvailableAt: "2024-01-01", updatedAt: "2026-11-25" }), "2026-11-29T09:00:00Z"),
    ).toBe("updated");
  });
});

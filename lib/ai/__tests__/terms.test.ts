import { describe, expect, it } from "vitest";
import { fallbackTopicName, tidySuggestedTerms, type TermLists } from "@/lib/ai/terms";

const base: TermLists = {
  topicName: "Hemoglobin Oxygenation",
  keywords: [],
  synonyms: [],
  genes: [],
  organisms: [],
  diseases: [],
  techniques: [],
};

describe("tidySuggestedTerms", () => {
  it("drops a single word that a longer suggested phrase already contains, across spellings", () => {
    const out = tidySuggestedTerms({
      ...base,
      keywords: ["hemoglobin oxygen affinity", "Bohr effect"],
      synonyms: ["haemoglobin", "2,3-BPG", "Hb allostery"],
    });
    expect(out.synonyms).toEqual(["2,3-BPG", "Hb allostery"]);
    expect(out.keywords).toEqual(["hemoglobin oxygen affinity", "Bohr effect"]);
  });

  it("keeps a single word that no phrase contains", () => {
    const out = tidySuggestedTerms({ ...base, keywords: ["spectinomycin resistance"], synonyms: ["natriegens"] });
    expect(out.synonyms).toEqual(["natriegens"]);
  });

  it("drops human as an organism, since it does not narrow the search", () => {
    const out = tidySuggestedTerms({ ...base, organisms: ["Homo sapiens", "Vibrio natriegens", "humans"] });
    expect(out.organisms).toEqual(["Vibrio natriegens"]);
  });

  it("removes case-insensitive duplicates and caps diseases at three", () => {
    const out = tidySuggestedTerms({
      ...base,
      keywords: ["Bohr effect", "bohr effect"],
      diseases: ["a1", "b2", "c3", "d4"],
    });
    expect(out.keywords).toEqual(["Bohr effect"]);
    expect(out.diseases).toHaveLength(3);
  });
});

describe("fallbackTopicName", () => {
  it("keeps a short question as the name, without the question mark", () => {
    expect(fallbackTopicName("How do phages evade CRISPR?")).toBe("How do phages evade CRISPR");
  });

  it("cuts a long question at a word boundary, at most 60 characters plus an ellipsis", () => {
    const name = fallbackTopicName("How does Vibrio natriegens evolve resistance to spectinomycin, and at what fitness cost?");
    expect(name).toBe("How does Vibrio natriegens evolve resistance to…");
    expect(name.length).toBeLessThanOrEqual(61);
  });
});

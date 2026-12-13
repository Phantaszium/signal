import { describe, expect, it } from "vitest";
import {
  angleMatches,
  deriveStrategy,
  europePmcQuery,
  foldText,
  normalizeAngles,
  profileHash,
  pubmedQuery,
  strategyIsCurrent,
  termMatches,
  trialsQuery,
  zenodoQuery,
  type SearchAngle,
} from "@/lib/discovery/angles";
import { profile } from "@/test/fixtures";

const mech: SearchAngle = {
  id: "mech",
  label: "Molecular mechanisms",
  kind: "mechanism",
  groups: [["hemoglobin", "haemoglobin"], ["allostery", "cooperativity"]],
};

describe("Boolean query construction", () => {
  it("ORs synonyms within a concept and ANDs concepts, for PubMed", () => {
    expect(pubmedQuery(mech, "2026-09-01", "2026-11-29")).toBe(
      '(("hemoglobin"[Title/Abstract] OR "haemoglobin"[Title/Abstract]) AND ("allostery"[Title/Abstract] OR "cooperativity"[Title/Abstract])) AND ("2026/09/01"[EDAT] : "2026/11/29"[EDAT])',
    );
  });

  it("uses each source's own syntax", () => {
    expect(europePmcQuery(mech, "SRC:PPR")).toBe(
      '((TITLE_ABS:"hemoglobin" OR TITLE_ABS:"haemoglobin") AND (TITLE_ABS:"allostery" OR TITLE_ABS:"cooperativity")) AND SRC:PPR',
    );
    expect(trialsQuery({ ...mech, groups: [["sickle cell disease"], ["oxygen affinity", "voxelotor"]] })).toBe(
      '("sickle cell disease") AND ("oxygen affinity" OR voxelotor)',
    );
    expect(zenodoQuery(mech)).toBe('("hemoglobin" OR "haemoglobin") AND ("allostery" OR "cooperativity")');
  });

  it("strips characters that would break a query out of its group", () => {
    const evil = { ...mech, groups: [['hemo"globin) OR (cancer']] };
    expect(pubmedQuery(evil, "2026-01-01", "2026-01-02")).toContain('"hemo globin OR cancer"[Title/Abstract]');
  });
});

describe("normalizeAngles", () => {
  it("drops empty groups and duplicate angles, dedupes terms and caps sizes", () => {
    const out = normalizeAngles([
      mech,
      { ...mech, id: "again", groups: [["cooperativity", "allostery"], ["Haemoglobin", "hemoglobin"]] },
      { id: "empty", label: "Empty", kind: "core", groups: [[""], []] },
      { id: "dupe", label: "Terms", kind: "core", groups: [["Bohr effect", "bohr effect", "x"]] },
    ]);
    expect(out.map((a) => a.id)).toEqual(["mech", "dupe"]);
    expect(out[1].groups).toEqual([["Bohr effect"]]);
  });

  it("caps a strategy at ten angles", () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ ...mech, id: `a${i}`, groups: [[`term${i}`]] }));
    expect(normalizeAngles(many)).toHaveLength(10);
  });
});

describe("deriveStrategy", () => {
  it("never searches an entity, technique or disease on its own", () => {
    const s = deriveStrategy(profile({ techniques: ["CRISPR screen"], organisms: ["Mus musculus"] }));
    for (const a of s.angles) {
      if (a.id.startsWith("k") || a.id === "syn") continue;
      expect(a.groups.length).toBeGreaterThan(1);
    }
    expect(s.origin).toBe("derived");
    expect(s.profileHash).toBe(profileHash(profile({ techniques: ["CRISPR screen"], organisms: ["Mus musculus"] })));
  });
});

describe("profileHash / strategyIsCurrent", () => {
  it("changes when a searched field changes, not when term order or case does", () => {
    const p = profile();
    expect(profileHash({ ...p, keywords: [...p.keywords].reverse().map((k) => k.toUpperCase()) })).toBe(profileHash(p));
    expect(profileHash({ ...p, description: "new" })).not.toBe(profileHash(p));
    expect(strategyIsCurrent(deriveStrategy(p), p)).toBe(true);
    expect(strategyIsCurrent(deriveStrategy(p), { ...p, keywords: ["other"] })).toBe(false);
    expect(strategyIsCurrent(null, p)).toBe(false);
  });
});

describe("local matching", () => {
  it("matches whole words across spellings, hyphens and plurals", () => {
    const text = foldText("Haemoglobin variants alter cooperativity in sickle-cell disease");
    expect(termMatches(text, "hemoglobin variant")).toBe(true);
    expect(termMatches(text, "sickle cell disease")).toBe(true);
    expect(termMatches(foldText("metastatic tumours"), "MET")).toBe(false);
    expect(angleMatches(text, mech)).toBe(true);
    expect(angleMatches(foldText("hemoglobin levels in anemia"), mech)).toBe(false);
  });
});

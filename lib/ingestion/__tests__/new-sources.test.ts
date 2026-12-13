import { describe, expect, it } from "vitest";
import { trialKind } from "@/lib/ingestion/clinicaltrials";
import { parseRegulatoryFeed } from "@/lib/ingestion/regulatory";
import { mapZenodo } from "@/lib/ingestion/zenodo";

describe("parseRegulatoryFeed", () => {
  const xml = `<rss><channel>
    <item><title>FDA Approves Etavopivat for Sickle Cell Disease</title>
      <link>http://www.fda.gov/news-events/press-announcements/fda-approves-etavopivat</link>
      <description>The FDA today approved etavopivat, a pyruvate kinase activator that lowers 2,3-DPG &amp; raises hemoglobin oxygen affinity.</description>
      <pubDate>Mon, 23 Nov 2026 13:25:08 EST</pubDate></item>
    <item><title>Old news</title><link>https://www.fda.gov/old</link><pubDate>Mon, 01 Jan 2024 10:00:00 EST</pubDate></item>
    <item><title>No date</title><link>https://www.fda.gov/x</link></item>
  </channel></rss>`;
  const feed = { origin: "fda" as const, label: "U.S. Food and Drug Administration", url: "" };

  it("maps items in the window to regulatory announcements", () => {
    const out = parseRegulatoryFeed(xml, feed, { from: "2026-11-01", to: "2026-11-30" });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      title: "FDA Approves Etavopivat for Sickle Cell Disease",
      type: "regulatory",
      kind: "regulatory",
      origin: "fda",
      publishedAt: "2026-11-23",
      url: "https://www.fda.gov/news-events/press-announcements/fda-approves-etavopivat",
    });
    expect(out[0].abstract).toContain("2,3-DPG & raises");
  });
});

describe("trialKind", () => {
  const study = (first: string, last: string, results?: string, hasResults = false) => ({
    hasResults,
    protocolSection: {
      statusModule: {
        studyFirstPostDateStruct: { date: first },
        lastUpdatePostDateStruct: { date: last },
        resultsFirstPostDateStruct: results ? { date: results } : undefined,
      },
    },
  });
  it("tells a new registration, posted results and other updates apart", () => {
    expect(trialKind(study("2026-11-20", "2026-11-20"), "2026-11-15")).toBe("trial_registered");
    expect(trialKind(study("2023-01-01", "2026-11-20", "2026-11-20", true), "2026-11-15")).toBe("trial_results");
    expect(trialKind(study("2023-01-01", "2026-11-20", "2025-01-01", true), "2026-11-15")).toBe("trial_update");
    expect(trialKind(study("2023-01-01", "2026-11-20"), "2026-11-15")).toBe("trial_update");
  });
});

describe("mapZenodo", () => {
  it("keeps datasets and software, and drops other record types", () => {
    const base = { id: 1, created: "2026-11-02T00:00:00Z", metadata: { title: "MD trajectories of hemoglobin", description: "<p>Raw data</p>" } };
    expect(mapZenodo({ ...base, metadata: { ...base.metadata, resource_type: { type: "dataset" } } })).toMatchObject({
      id: "zenodo-1",
      kind: "dataset",
      firstAvailableAt: "2026-11-02",
    });
    expect(mapZenodo({ ...base, metadata: { ...base.metadata, resource_type: { type: "software" }, version: "2.0" } })?.kind).toBe("software");
    expect(mapZenodo({ ...base, metadata: { ...base.metadata, resource_type: { type: "publication" } } })).toBeNull();
  });
});

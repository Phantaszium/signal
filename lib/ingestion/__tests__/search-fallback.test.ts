import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { searchLiterature } from "../europepmc";

const esearch = (ids: string[], count: number) => ({ esearchresult: { idlist: ids, count: String(count) } });
const esummary = (ids: string[]) => ({
  result: Object.fromEntries(ids.map((id) => [id, { uid: id, title: `Paper ${id}.`, source: "J", pubdate: "2025 Jan 1", authors: [] }])),
});

/** Europe PMC answers with `epmc`; NCBI answers as a working PubMed unless `ncbiDown`. */
function stubFetch(epmc: "down" | "error", ncbiDown = false) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("ebi.ac.uk")) {
        if (epmc === "down") throw new Error("timeout");
        return new Response("busy", { status: 503 });
      }
      if (ncbiDown) throw new Error("timeout");
      if (url.includes("esearch")) {
        const start = Number(new URL(url).searchParams.get("retstart"));
        return Response.json(start === 0 ? esearch(["1", "2"], 3) : esearch(["3"], 3));
      }
      if (url.includes("esummary")) return Response.json(esummary(new URL(url).searchParams.get("id")!.split(",")));
      return new Response("", { status: 200 });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("Discover search fallback", () => {
  it("searches PubMed when Europe PMC is unreachable, and says so", async () => {
    stubFetch("down");
    const r = await searchLiterature("hemoglobin", { sort: "relevance" }, { pageSize: 2 });
    expect(r.ok && r.fallback).toBe("pubmed");
    expect(r.ok && r.hits.map((h) => h.publication.id)).toEqual(["pmid-1", "pmid-2"]);
    expect(r.ok && r.total).toBe(3);
    expect(r.ok && r.nextCursor).toBe("pubmed:2");
  });

  it("keeps later pages on PubMed, without repeats", async () => {
    const calls = stubFetch("error");
    const r = await searchLiterature("hemoglobin", {}, { cursor: "pubmed:2", pageSize: 2 });
    expect(r.ok && r.hits.map((h) => h.publication.id)).toEqual(["pmid-3"]);
    expect(r.ok && r.nextCursor).toBeNull();
    expect(calls.some((u) => u.includes("ebi.ac.uk"))).toBe(false);
  });

  it("reports an outage, not an empty result, when both sources fail", async () => {
    stubFetch("down", true);
    const r = await searchLiterature("hemoglobin");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/source outage, not an empty search/);
  });

  it("does not fall back for preprint-only searches or mid-list Europe PMC pages", async () => {
    stubFetch("error");
    const pre = await searchLiterature("hemoglobin", { type: "preprint" });
    expect(!pre.ok && pre.reason).toMatch(/Preprint search/);
    const page2 = await searchLiterature("hemoglobin", {}, { cursor: "AoE123" });
    expect(!page2.ok && page2.reason).toMatch(/No more results/);
  });
});

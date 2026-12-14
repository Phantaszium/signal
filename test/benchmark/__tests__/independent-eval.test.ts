import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTRUCTIONS, loadItems, parseVerdict, shuffle, userMessage } from "../../../benchmark/independent/prompt.mjs";

const dir = join(process.cwd(), "benchmark/independent");

describe("independent evaluation harness", () => {
  it("never reads existing labels, Claude assessments or other evaluators' output", () => {
    for (const f of ["prompt.mjs", "run.mjs"]) {
      const src = readFileSync(join(dir, f), "utf8").replace(/^\s*\/\/.*$/gm, "");
      expect(src).not.toMatch(/key\.json|labels|model-compare|results\.json|out\/[^"]*\.json"|readdirSync/);
    }
  });

  it("sends only the profile, title, abstract and the shared rubric", () => {
    const { profiles, items } = loadItems();
    expect(items).toHaveLength(62);
    const it0 = items[0];
    const msg = userMessage(profiles[it0.profile], it0);
    expect(msg).toContain(it0.title);
    expect(msg).toContain(profiles[it0.profile].description);
    for (const leak of [it0.url, it0.source, it0.id].filter(Boolean)) expect(msg).not.toContain(leak);
    expect(INSTRUCTIONS).toMatch(/3 = Highly relevant/);
    expect(INSTRUCTIONS).not.toMatch(/Claude|Opus|Sonnet|other reviewer/i);
  });

  it("shuffles deterministically into a permutation", () => {
    const xs = Array.from({ length: 62 }, (_, i) => i);
    const a = shuffle(xs, 42);
    expect(shuffle(xs, 42)).toEqual(a);
    expect(shuffle(xs, 43)).not.toEqual(a);
    expect([...a].sort((x: number, y: number) => x - y)).toEqual(xs);
  });

  it("accepts only well-formed verdicts", () => {
    expect(parseVerdict('{"grade":2,"confidence":"high","justification":"x"}')).toEqual({ grade: 2, confidence: "high", justification: "x" });
    expect(parseVerdict('{"grade":4,"confidence":"high","justification":"x"}')).toBeNull();
    expect(parseVerdict('{"grade":1,"confidence":"sure","justification":"x"}')).toBeNull();
    expect(parseVerdict("not json")).toBeNull();
  });

  it("dry run needs no key and makes no calls", () => {
    const out = execFileSync("node", [join(dir, "run.mjs"), "--provider", "gemini", "--model", "m", "--dry-run"], { env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
    expect(out).toMatch(/62 requests/);
  });

  it("builds consensus without forcing disagreements, and keeps refusals separate", () => {
    const { items } = loadItems();
    const tmp = mkdtempSync(join(tmpdir(), "indep-"));
    const run = (provider: string, gradeOf: (i: number) => number | "refused") => ({
      provider, model: `${provider}-m`, pass: 1, totalUsd: 0.1,
      results: items.map((it: { id: string; profile: string }, i: number) => {
        const gr = gradeOf(i);
        return gr === "refused"
          ? { id: it.id, profile: it.profile, status: "refused", detail: "SAFETY", latencyMs: 1, attempts: [] }
          : { id: it.id, profile: it.profile, status: "ok", grade: gr, confidence: i % 5 ? "high" : "low", justification: "", latencyMs: 1000, attempts: [] };
      }),
    });
    writeFileSync(join(tmp, "openai.json"), JSON.stringify(run("openai", (i) => i % 4)));
    writeFileSync(join(tmp, "gemini.json"), JSON.stringify(run("gemini", (i) => (i === 0 ? "refused" : i % 7 === 0 ? (i + 2) % 4 : i % 4))));
    const out = execFileSync("node", [join(dir, "score.mjs"), tmp], { encoding: "utf8" });
    expect(out).toMatch(/not expert human ground truth/);
    const report = JSON.parse(readFileSync(join(tmp, "report.json"), "utf8"));
    const counts = report.agreement.statusCounts;
    expect(counts["no-reference"]).toBe(1);
    expect(counts.consensus + counts["disagree-by-1"] + counts["disagree-by-2+"] + counts["no-reference"]).toBe(62);
    expect(report.referenceLabels[items[0].id].consensus).toBeNull();
    const disagreed = Object.values(report.referenceLabels as Record<string, { status: string; consensus: number | null }>).filter((r) => r.status.startsWith("disagree"));
    expect(disagreed.length).toBeGreaterThan(0);
    expect(disagreed.every((r) => r.consensus === null)).toBe(true);
  });
});

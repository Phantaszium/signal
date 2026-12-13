import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { it } from "vitest";
import { BENCH_PROFILES } from "@/test/benchmark/profiles";

/**
 * Builds the human relevance-review set from the benchmark's labelled pool:
 * about 65 records, stratified so each kind of judgement the benchmark relies
 * on is checked by a person.
 *
 *   benchmark/review/items.json  what the reviewer sees: profile, title,
 *                                abstract, link. No AI grade, no stratum.
 *   benchmark/review/key.json    AI grade, Haiku's answer and strata, kept
 *                                local for scoring agreement afterwards.
 *
 *   SIGNAL_REVIEW_SET=1 npx vitest run test/benchmark/__tests__/review-set.test.ts
 *
 * Deterministic: the same inputs always give the same set and order.
 */

type Labels = Record<string, { grade: number; reason: string; title: string }>;
interface Pooled {
  id: string;
  title: string;
  abstract: string;
  url?: string;
  doi?: string | null;
  source: string;
  type?: string;
  kind?: string | null;
  publishedAt?: string;
}
interface ScreenAnswer {
  ok: boolean;
  decision?: "relevant" | "uncertain" | "not_relevant";
}
type TriageCache = Record<string, { haiku: ScreenAnswer; sonnet: ScreenAnswer | null }>;
interface Runs {
  old: { topK: string[] };
  new: { topK: string[] };
  reference: string[];
}

/** Picks per profile from each stratum, before de-duplication. */
const QUOTA = {
  highly_relevant: 3,
  relevant: 3,
  borderline: 2,
  haiku_rejected: 2,
  pipeline_disagreement: 2,
  not_relevant: 1,
};

const hash = (s: string) => parseInt(createHash("md5").update(s).digest("hex").slice(0, 8), 16);
const pick = <T extends { id: string }>(xs: T[], n: number, seed: string) =>
  [...xs].sort((a, b) => hash(seed + a.id) - hash(seed + b.id)).slice(0, n);

function sourceUrl(p: Pooled): string | null {
  if (p.url?.startsWith("https://")) return p.url;
  if (p.doi) return `https://doi.org/${p.doi}`;
  const pmid = /^pmid-(\d+)$/.exec(p.id)?.[1];
  if (pmid) return `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  const nct = /(NCT\d{8})/.exec(p.id)?.[1];
  if (nct) return `https://clinicaltrials.gov/study/${nct}`;
  return null;
}

it.skipIf(!process.env.SIGNAL_REVIEW_SET)("builds the human review set", () => {
  const items: Record<string, unknown>[] = [];
  const key: Record<string, unknown> = {};
  const profiles: Record<string, { name: string; description: string; terms: string }> = {};
  const counts: Record<string, Record<string, number>> = {};

  for (const bp of BENCH_PROFILES) {
    const labels: Labels = JSON.parse(readFileSync(`benchmark/labels/${bp.id}.json`, "utf8"));
    const pool: Pooled[] = JSON.parse(readFileSync(`benchmark/pool/${bp.id}.json`, "utf8"));
    const triage: TriageCache = existsSync(`benchmark/triage/${bp.id}.json`)
      ? JSON.parse(readFileSync(`benchmark/triage/${bp.id}.json`, "utf8"))
      : {};
    const runs: Runs | null = existsSync(`benchmark/runs/${bp.id}.json`)
      ? JSON.parse(readFileSync(`benchmark/runs/${bp.id}.json`, "utf8"))
      : null;
    const p = bp.profile;
    profiles[bp.id] = {
      name: p.program,
      description: p.description,
      terms: [...p.keywords, ...p.synonyms, ...p.genes, ...p.organisms, ...p.diseases, ...p.techniques].join(", "),
    };

    const labelled = pool.filter((r) => labels[r.id] && r.abstract && r.abstract.length > 80);
    const grade = (r: Pooled) => labels[r.id].grade;
    const haiku = (r: Pooled) => triage[r.id]?.haiku;
    const oldTop = new Set(runs?.old.topK ?? []);
    const newTop = new Set(runs?.new.topK ?? []);

    const strata: Record<keyof typeof QUOTA, Pooled[]> = {
      highly_relevant: labelled.filter((r) => grade(r) === 3),
      relevant: labelled.filter((r) => grade(r) === 2),
      // Borderline: AI said adjacent, or the cheap screen was unsure.
      borderline: labelled.filter((r) => grade(r) === 1 || haiku(r)?.decision === "uncertain"),
      // Ruled out by Haiku; prefer those the AI labeller graded above 0.
      haiku_rejected: labelled
        .filter((r) => haiku(r)?.ok && haiku(r)?.decision === "not_relevant")
        .sort((a, b) => grade(b) - grade(a))
        .slice(0, 8),
      // In one pipeline's top 40 and not the other's.
      pipeline_disagreement: labelled.filter((r) => oldTop.has(r.id) !== newTop.has(r.id)),
      not_relevant: labelled.filter((r) => grade(r) === 0),
    };

    const chosen = new Map<string, Set<string>>();
    for (const [stratum, quota] of Object.entries(QUOTA) as [keyof typeof QUOTA, number][]) {
      const fresh = strata[stratum].filter((r) => !chosen.has(r.id));
      for (const r of pick(fresh, quota, `${bp.id}:${stratum}`)) chosen.set(r.id, new Set([stratum]));
    }
    // Record every stratum each chosen item belongs to, for scoring.
    for (const [stratum, rows] of Object.entries(strata)) for (const r of rows) chosen.get(r.id)?.add(stratum);

    const byId = new Map(pool.map((r) => [r.id, r]));
    const ordered = [...chosen.keys()].sort((a, b) => hash(`order:${a}`) - hash(`order:${b}`));
    counts[bp.id] = {};
    for (const id of ordered) {
      const r = byId.get(id)!;
      const reviewId = `${bp.id}__${id}`;
      items.push({
        id: reviewId,
        profile: bp.id,
        title: r.title,
        abstract: r.abstract.slice(0, 4000),
        url: sourceUrl(r),
        kind: r.kind ?? r.type ?? null,
        source: r.source,
        date: r.publishedAt?.slice(0, 10) ?? null,
      });
      key[reviewId] = {
        profile: bp.id,
        specificity: bp.specificity,
        publicationId: id,
        aiGrade: labels[id].grade,
        aiReason: labels[id].reason,
        haiku: haiku(r)?.ok ? haiku(r)?.decision : haiku(r) ? "failed" : null,
        sonnet: triage[id]?.sonnet?.ok ? triage[id]?.sonnet?.decision : null,
        inOldTop: oldTop.has(id),
        inNewTop: newTop.has(id),
        strata: [...chosen.get(id)!],
      };
      for (const s of chosen.get(id)!) counts[bp.id][s] = (counts[bp.id][s] ?? 0) + 1;
    }
  }

  mkdirSync("benchmark/review", { recursive: true });
  writeFileSync("benchmark/review/items.json", JSON.stringify({ profiles, items }, null, 1));
  writeFileSync("benchmark/review/key.json", JSON.stringify(key, null, 2));
  console.log(JSON.stringify({ items: items.length, counts }, null, 2));
});

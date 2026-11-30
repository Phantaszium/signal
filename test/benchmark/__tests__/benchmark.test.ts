import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { it } from "vitest";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { anthropic } from "@/lib/ai/evaluate";
import { aiFailureKind, BLOCKING_KINDS, recordUsage } from "@/lib/ai/usage";
import { costUsd, usageOf } from "@/lib/monitoring/cost";
import { angleMatches, foldText, type SearchStrategy } from "@/lib/discovery/angles";
import { embeddingsEnabled } from "@/lib/discovery/embeddings";
import { rankTopicRecords, runEmbeddings, topicEmbeddings } from "@/lib/discovery/rank";
import { generateStrategy } from "@/lib/discovery/strategy";
import { env } from "@/lib/env";
import { fetchTrials, searchTrialsAngles } from "@/lib/ingestion/clinicaltrials";
import { fetchEuropePmcPreprints, searchEuropePmcAngles } from "@/lib/ingestion/europepmc";
import type { SourceResult } from "@/lib/ingestion/http";
import { fetchPubMed, searchPubMedAngles } from "@/lib/ingestion/pubmed";
import { fetchRegulatory } from "@/lib/ingestion/regulatory";
import { searchZenodoAngles } from "@/lib/ingestion/zenodo";
import { allocateCandidates, type Candidate } from "@/lib/monitoring/plan";
import { prefilterScore } from "@/lib/ranking/scoring";
import type { MonitoringTopic, Publication } from "@/lib/types";
import { loadBenchmarkEnv } from "@/test/benchmark/env";
import { BENCH_PROFILES, type BenchProfile } from "@/test/benchmark/profiles";

/**
 * Old vs new discovery, on identical sources (PubMed, Europe PMC preprints,
 * ClinicalTrials.gov) and an identical 90-day window. Expanded sources
 * (Zenodo, FDA/EMA) are measured separately.
 *
 * Ground truth: a pooled, graded label set (TREC-style). Each pipeline's top
 * 60 plus a deterministic sample of 30 from the rest of what it retrieved is
 * labelled 0-3 by Claude against the full profile, and cached in
 * benchmark/labels/ for human review. Recall is pooled recall: relative to
 * every relevant record either pipeline found. The sample estimates how many
 * relevant records each pipeline retrieved but left unlabelled.
 *
 *   SIGNAL_BENCHMARK=1 npx vitest run test/benchmark  (needs ANTHROPIC_API_KEY)
 */

const WINDOW = { from: "2026-08-31", to: "2026-11-28" };
/** The assessment budget of a topic's first look-back: 25 per run + 15 backfill. */
const K = 40;
const POOL_TOP = 60;
const POOL_SAMPLE = 30;
/** PubMed best-match records labelled as an independent recall reference. */
const REFERENCE_SIZE = 60;
/** Estimated cost of one scheduled (batch) assessment on Opus 5.5; see docs/discovery-pipeline.md. */
const COST_PER_ASSESSMENT = 0.023;
const OUT = "benchmark";

/**
 * Spending cap for one benchmark process (labelling only), calculated from
 * reported token usage. Set with SIGNAL_BENCHMARK_BUDGET_USD.
 */
const BENCH_BUDGET_USD = Number(process.env.SIGNAL_BENCHMARK_BUDGET_USD) || 20;
const spend: { usd: number; stopped: string | null } = { usd: 0, stopped: null };

const labelSchema = z.object({
  grade: z.number().describe("0 not relevant, 1 adjacent background, 2 relevant, 3 highly relevant"),
  reason: z.string(),
});

const LABEL_PROMPT = `You are building a relevance-judgement set for evaluating a literature-monitoring tool. Given a student's research description and one record (paper, preprint, trial, dataset or announcement), grade how useful the record would be to this student's project:
3 = highly relevant: bears directly on their question, a core mechanism, or a method they use.
2 = relevant: a clear mechanistic, methodological or translational link they would want to know about.
1 = adjacent: same broad area, background at most.
0 = not relevant: shares words but not substance, or unrelated.
Judge the science, not keyword overlap. Reply with the grade and a one-sentence reason.`;

interface Ranked {
  pub: Publication;
  score: number;
}

const hash = (s: string) => parseInt(createHash("md5").update(s).digest("hex").slice(0, 8), 16);
const deterministicSample = <T extends { pub: Publication }>(xs: T[], n: number, seed: string) =>
  [...xs].sort((a, b) => hash(seed + a.pub.id) - hash(seed + b.pub.id)).slice(0, n);

function mergeResults(results: (SourceResult | null | undefined)[]): Publication[] {
  const byKey = new Map<string, Publication>();
  for (const r of results)
    for (const p of r?.publications ?? []) {
      const k = p.doi ? `doi:${p.doi.toLowerCase()}` : p.id;
      if (!byKey.has(k) && !byKey.has(p.id)) byKey.set(k, p);
    }
  return [...byKey.values()];
}

async function oldPipeline(bp: BenchProfile, deadline: number) {
  const t0 = Date.now();
  const [pm, ct, ep] = await Promise.all([
    fetchPubMed(bp.profile, { ...WINDOW, deadline, limit: 200 }),
    fetchTrials(bp.profile, { ...WINDOW, deadline, limit: 100 }),
    fetchEuropePmcPreprints(bp.profile, { ...WINDOW, deadline }),
  ]);
  const retrieved = mergeResults([pm, ct, ep]);
  const ranked: Ranked[] = retrieved
    .map((pub) => ({ pub, pf: prefilterScore(pub, bp.profile, "balanced") }))
    .filter((x) => x.pf.passes)
    .map((x) => ({ pub: x.pub, score: x.pf.score }))
    .sort((a, b) => b.score - a.score);
  return {
    retrieved,
    ranked,
    topK: ranked.slice(0, K),
    scanned: (pm?.scanned ?? 0) + (ct?.scanned ?? 0) + (ep?.scanned ?? 0),
    ms: Date.now() - t0,
    sources: sourceCounts({ pubmed: pm, trials: ct, europepmc: ep }),
  };
}

/**
 * Retrieval settings for the new pipeline. "base" is production's first
 * look-back. The others are tested side by side in the same run (same day,
 * same strategy, same labels) with SIGNAL_BENCHMARK_VARIANTS=wide,relevance.
 * The assessment budget K is the same for all, so they differ in API calls
 * and latency, not in AI assessment cost.
 */
interface Variant {
  perAngle: number;
  exploratoryLimit: number;
  /** Most PubMed records read in total. */
  max: number;
  sort: "date" | "relevance";
}
const VARIANTS: Record<string, Variant> = {
  base: { perAngle: 40, exploratoryLimit: 25, max: 300, sort: "date" },
  /** The baseline again, to measure run-to-run noise from live sources. */
  "base-repeat": { perAngle: 40, exploratoryLimit: 25, max: 300, sort: "date" },
  wide: { perAngle: 100, exploratoryLimit: 40, max: 600, sort: "date" },
  relevance: { perAngle: 40, exploratoryLimit: 25, max: 300, sort: "relevance" },
  "wide-relevance": { perAngle: 100, exploratoryLimit: 40, max: 600, sort: "relevance" },
};

async function newPipeline(bp: BenchProfile, strategy: SearchStrategy, deadline: number, variant: Variant = VARIANTS.base) {
  const t0 = Date.now();
  const lim = { perAngle: variant.perAngle, exploratoryLimit: variant.exploratoryLimit };
  const [pm, ct, ep] = await Promise.all([
    searchPubMedAngles(strategy.angles, { ...WINDOW, deadline, ...lim, max: variant.max, sort: variant.sort }),
    searchTrialsAngles(strategy.angles, { ...WINDOW, deadline, perAngle: 15, exploratoryLimit: 15 }),
    searchEuropePmcAngles(strategy.angles, { ...WINDOW, deadline, ...lim }),
  ]);
  const retrieved = mergeResults([pm, ct, ep]);
  const angleOf = (id: string) => [...(pm?.angleIds.get(id) ?? []), ...(ct?.angleIds.get(id) ?? []), ...(ep?.angleIds.get(id) ?? [])];
  const topic = topicFor(bp, strategy);
  const vectors = await runEmbeddings(retrieved, deadline);
  const { embeddings } = await topicEmbeddings(topic, strategy, deadline);
  const ranks = rankTopicRecords(
    { topic, strategy, embeddings, records: retrieved.map((pub) => ({ pub, angles: angleOf(pub.id) })) },
    embeddings ? vectors : null,
  );
  const candidates: Candidate[] = retrieved
    .map((pub) => ({ pub, h: ranks.get(pub.id)! }))
    .filter((x) => x.h.passes)
    .map((x) => ({ publication: x.pub, prefilter: x.h.score, topicId: "t", angle: x.h.primaryAngle, exploratory: x.h.exploratory }));
  const ranked: Ranked[] = [...candidates].sort((a, b) => b.prefilter - a.prefilter).map((c) => ({ pub: c.publication, score: c.prefilter }));
  const { chosen } = allocateCandidates(new Map([["t", candidates]]), K);
  const mode = embeddings && vectors?.size ? "embedding" : "lexical";
  return {
    retrieved,
    ranked,
    topK: chosen.map((c) => ({ pub: c.publication, score: c.prefilter })),
    scanned: (pm?.scanned ?? 0) + (ct?.scanned ?? 0) + (ep?.scanned ?? 0),
    ms: Date.now() - t0,
    mode,
    pubmedRead: pm?.publications.length ?? 0,
    saturatedAngles: Object.values(pm?.perAngle ?? {}).filter((a) => a.count > a.read).length,
    sources: sourceCounts({ pubmed: pm, trials: ct, europepmc: ep }),
  };
}

/** Records per source, and which sources failed or were cut short, to explain run-to-run noise. */
function sourceCounts(results: Record<string, SourceResult | null | undefined>) {
  return Object.fromEntries(
    Object.entries(results).map(([k, r]) => [k, r ? { records: r.publications.length, complete: r.complete ?? null } : "failed"]),
  );
}

async function expandedSources(bp: BenchProfile, strategy: SearchStrategy, deadline: number) {
  const [zen, reg] = await Promise.all([
    searchZenodoAngles(strategy.angles, { ...WINDOW, deadline, perAngle: 10 }),
    fetchRegulatory({ ...WINDOW, deadline }),
  ]);
  const topic = topicFor(bp, strategy);
  const records = [...(zen?.publications ?? []), ...(reg?.publications ?? [])].map((pub) => ({
    pub,
    angles: zen?.angleIds.get(pub.id) ?? strategy.angles.filter((a) => angleMatches(foldText(`${pub.title} ${pub.abstract}`), a)).map((a) => a.id),
  }));
  const ranks = rankTopicRecords({ topic, strategy, embeddings: null, records }, null);
  return {
    zenodo: zen?.publications.length ?? 0,
    regulatory: reg?.publications.length ?? 0,
    passing: records.filter((r) => ranks.get(r.pub.id)!.passes).map((r) => r.pub),
  };
}

function topicFor(bp: BenchProfile, strategy: SearchStrategy): MonitoringTopic {
  return {
    id: bp.id,
    profile: bp.profile,
    sensitivity: "balanced",
    sources: ["pubmed", "clinicaltrials", "europepmc", "biorxiv", "medrxiv"],
    active: true,
    backfilledAt: null,
    lastCheckedAt: null,
    createdAt: new Date().toISOString(),
    strategy,
  };
}

type Labels = Record<string, { grade: number; reason: string; title: string }>;

async function label(bp: BenchProfile, pubs: Publication[], labels: Labels): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) await labelOnce(bp, pubs, labels);
}

async function labelOnce(bp: BenchProfile, pubs: Publication[], labels: Labels): Promise<void> {
  const todo = pubs.filter((p) => !labels[p.id]);
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < todo.length && !spend.stopped) {
        const p = todo[next++];
        const started = Date.now();
        try {
          const msg = await anthropic().beta.messages.create({
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
            model: env.model(),
            max_tokens: 8000,
            system: LABEL_PROMPT,
            messages: [
              {
                role: "user",
                content: `<research>\n${bp.profile.program}\n${bp.profile.description}\n</research>\n<record>\nType: ${p.kind ?? p.type}\nTitle: ${p.title}\n${p.abstract.slice(0, 3000)}\n</record>`,
              },
            ],
            output_config: { effort: "low", format: zodOutputFormat(labelSchema) },
          });
          const usage = usageOf(msg.usage);
          spend.usd += usage ? costUsd(usage, msg.model) : 0;
          await recordUsage([{ workflow: "benchmark", stage: "generation", model: msg.model, usage, ok: msg.stop_reason === "end_turn", latencyMs: Date.now() - started }]);
          if (spend.usd > BENCH_BUDGET_USD) spend.stopped = `spending limit $${BENCH_BUDGET_USD} reached`;
          if (msg.stop_reason !== "end_turn") throw new Error(`stop_reason ${msg.stop_reason}`);
          const text = [...msg.content].reverse().find((b) => b.type === "text");
          const parsed = labelSchema.parse(JSON.parse(text && "text" in text ? text.text : "{}"));
          labels[p.id] = { grade: Math.max(0, Math.min(3, Math.round(parsed.grade))), reason: parsed.reason, title: p.title };
        } catch (error) {
          const kind = aiFailureKind(error);
          if (kind) {
            await recordUsage([{ workflow: "benchmark", stage: "generation", model: env.model(), ok: false, errorKind: kind }]);
            // Stop instead of sending hundreds of calls that will all fail.
            if (BLOCKING_KINDS.has(kind)) spend.stopped = kind;
          }
          console.warn(`label failed for ${p.id}: ${error instanceof Error ? error.message : error}`);
        }
      }
    }),
  );
}

function dcg(grades: number[]): number {
  return grades.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
}

function metrics(
  run: { retrieved: Publication[]; ranked: Ranked[]; topK: Ranked[] },
  labels: Labels,
  allRelevant: Set<string>,
  strategy: SearchStrategy,
) {
  const rel = (id: string) => (labels[id]?.grade ?? -1) >= 2;
  const retrievedRel = run.retrieved.filter((p) => rel(p.id)).length;
  const topRel = run.topK.filter((r) => rel(r.pub.id));
  const labelledTop = run.topK.filter((r) => labels[r.pub.id]);
  const grades = run.topK.map((r) => Math.max(0, labels[r.pub.id]?.grade ?? 0));
  const ideal = Object.values(labels).map((l) => l.grade).sort((a, b) => b - a).slice(0, K);
  // Estimated relevant records retrieved but never labelled, from the sample.
  const unlabelled = run.retrieved.filter((p) => !labels[p.id]).length;
  const sampled = run.retrieved.filter((p) => labels[p.id] && !run.ranked.slice(0, POOL_TOP).some((r) => r.pub.id === p.id));
  const sampleRate = sampled.length ? sampled.filter((p) => rel(p.id)).length / sampled.length : 0;
  const angles = new Set<string>();
  for (const r of topRel) {
    const text = foldText(`${r.pub.title} ${r.pub.abstract}`);
    for (const a of strategy.angles) if (a.kind !== "exploratory" && angleMatches(text, a)) angles.add(a.id);
  }
  return {
    retrieved: run.retrieved.length,
    passedFilter: run.ranked.length,
    retrievalRecall: allRelevant.size ? retrievedRel / allRelevant.size : 0,
    candidateRecall: allRelevant.size ? topRel.length / allRelevant.size : 0,
    precisionAtK: labelledTop.length ? topRel.length / labelledTop.length : 0,
    relevantInTopK: topRel.length,
    highlyRelevantInTopK: run.topK.filter((r) => (labels[r.pub.id]?.grade ?? 0) === 3).length,
    ndcgAtK: dcg(ideal) ? dcg(grades) / dcg(ideal) : 0,
    anglesCovered: angles.size,
    costPerRelevant: topRel.length ? (run.topK.length * COST_PER_ASSESSMENT) / topRel.length : null,
    estimatedUnlabelledRelevant: Math.round(sampleRate * unlabelled),
  };
}

it.skipIf(!process.env.SIGNAL_BENCHMARK)("benchmarks old vs new discovery", { timeout: 3_600_000 }, async () => {
  loadBenchmarkEnv();
  mkdirSync(`${OUT}/labels`, { recursive: true });
  mkdirSync(`${OUT}/strategies`, { recursive: true });
  const only = process.env.SIGNAL_BENCHMARK_ONLY?.split(",");
  const variantNames = (process.env.SIGNAL_BENCHMARK_VARIANTS?.split(",") ?? []).filter((v) => v && v !== "base");
  for (const v of variantNames) if (!VARIANTS[v]) throw new Error(`Unknown variant ${v}: ${Object.keys(VARIANTS).join(", ")}`);
  const results: Record<string, unknown>[] = [];
  for (const bp of BENCH_PROFILES.filter((p) => !only || only.includes(p.id))) {
    const deadline = Date.now() + 180_000;
    const strategyFile = `${OUT}/strategies/${bp.id}.json`;
    const strategy: SearchStrategy = existsSync(strategyFile)
      ? JSON.parse(readFileSync(strategyFile, "utf8"))
      : await generateStrategy(bp.profile);
    writeFileSync(strategyFile, JSON.stringify(strategy, null, 2));

    const oldRun = await oldPipeline(bp, deadline);
    const newRun = await newPipeline(bp, strategy, deadline);
    const variantRuns: Record<string, Awaited<ReturnType<typeof newPipeline>>> = {};
    for (const v of variantNames) variantRuns[v] = await newPipeline(bp, strategy, Date.now() + 300_000, VARIANTS[v]);
    const expanded = await expandedSources(bp, strategy, deadline);
    // Independent recall check: PubMed's own best-match ranking of the broad
    // OR query over the same window. Neither pipeline controls what it finds.
    const reference = (await fetchPubMed(bp.profile, { ...WINDOW, deadline, limit: REFERENCE_SIZE, sort: "relevance" }))?.publications ?? [];

    const labelFile = `${OUT}/labels/${bp.id}.json`;
    const labels: Labels = existsSync(labelFile) ? JSON.parse(readFileSync(labelFile, "utf8")) : {};
    const pool = new Map<string, Publication>();
    for (const run of [oldRun, newRun, ...Object.values(variantRuns)]) {
      for (const r of run.ranked.slice(0, POOL_TOP)) pool.set(r.pub.id, r.pub);
      for (const r of run.topK) pool.set(r.pub.id, r.pub);
      const rest = run.retrieved.filter((p) => !run.ranked.slice(0, POOL_TOP).some((r) => r.pub.id === p.id)).map((pub) => ({ pub }));
      for (const r of deterministicSample(rest, POOL_SAMPLE, bp.id)) pool.set(r.pub.id, r.pub);
    }
    for (const p of expanded.passing.slice(0, 30)) pool.set(p.id, p);
    for (const p of reference) pool.set(p.id, p);
    await label(bp, [...pool.values()], labels);
    writeFileSync(labelFile, JSON.stringify(labels, null, 2));
    // The labelled records themselves, for the screening benchmark.
    // Merged with earlier runs, so records labelled before stay available.
    mkdirSync(`${OUT}/pool`, { recursive: true });
    const poolFile = `${OUT}/pool/${bp.id}.json`;
    const pooled = new Map<string, Record<string, unknown>>(
      existsSync(poolFile) ? (JSON.parse(readFileSync(poolFile, "utf8")) as { id: string }[]).map((p) => [p.id, p]) : [],
    );
    for (const p of pool.values())
      if (labels[p.id])
        pooled.set(p.id, {
          id: p.id,
          title: p.title,
          abstract: p.abstract,
          url: p.url,
          doi: p.doi,
          source: p.source,
          type: p.type,
          kind: p.kind,
          origin: p.origin,
          publishedAt: p.publishedAt,
        });
    writeFileSync(poolFile, JSON.stringify([...pooled.values()], null, 2));

    // A source that failed makes a run incomparable: live APIs (Europe PMC
    // outages, NCBI throttling) caused most of the run-to-run differences.
    const healthy = (run: { sources: Record<string, unknown> }) => Object.values(run.sources).every((s) => s !== "failed");
    const allHealthy = [oldRun, newRun, ...Object.values(variantRuns)].every(healthy);

    // Which records each run retrieved and put in its top K, for the human-review set.
    // Never overwrite a healthy record with one from a run where sources failed.
    mkdirSync(`${OUT}/runs`, { recursive: true });
    const ids = (run: { retrieved: Publication[]; topK: Ranked[] }) => ({
      retrieved: run.retrieved.map((p) => p.id),
      topK: run.topK.map((r) => r.pub.id),
    });
    if (allHealthy || !existsSync(`${OUT}/runs/${bp.id}.json`)) writeFileSync(
      `${OUT}/runs/${bp.id}.json`,
      JSON.stringify(
        {
          date: new Date().toISOString().slice(0, 10),
          old: ids(oldRun),
          new: ids(newRun),
          ...Object.fromEntries(Object.entries(variantRuns).map(([k, r]) => [k, ids(r)])),
          reference: reference.map((p) => p.id),
        },
        null,
        2,
      ),
    );

    const core = new Set(
      [...oldRun.retrieved, ...newRun.retrieved, ...Object.values(variantRuns).flatMap((r) => r.retrieved), ...reference].map((p) => p.id),
    );
    const allRelevant = new Set(Object.entries(labels).filter(([id, l]) => l.grade >= 2 && core.has(id)).map(([id]) => id));
    const result = {
      profile: bp.id,
      discipline: bp.discipline,
      specificity: bp.specificity,
      strategy: { origin: strategy.origin, angles: strategy.angles.length },
      ranking: newRun.mode,
      /** False when any source failed in any compared run: do not draw conclusions from it. */
      allSourcesHealthy: allHealthy,
      labelled: Object.keys(labels).length,
      relevantPooled: allRelevant.size,
      reference: {
        size: reference.length,
        relevant: reference.filter((p) => (labels[p.id]?.grade ?? 0) >= 2).length,
        foundByOld: reference.filter((p) => (labels[p.id]?.grade ?? 0) >= 2 && oldRun.retrieved.some((x) => x.id === p.id)).length,
        foundByNew: reference.filter((p) => (labels[p.id]?.grade ?? 0) >= 2 && newRun.retrieved.some((x) => x.id === p.id)).length,
        missedByNew: reference
          .filter((p) => (labels[p.id]?.grade ?? 0) >= 2 && !newRun.retrieved.some((x) => x.id === p.id))
          .map((p) => p.title),
      },
      missedRelevantByNew: [...allRelevant]
        .filter((id) => !newRun.retrieved.some((x) => x.id === id))
        .map((id) => labels[id].title),
      old: { ...metrics(oldRun, labels, allRelevant, strategy), scanned: oldRun.scanned, latencyMs: oldRun.ms, sources: oldRun.sources },
      new: {
        ...metrics(newRun, labels, allRelevant, strategy),
        scanned: newRun.scanned,
        latencyMs: newRun.ms,
        sources: newRun.sources,
        pubmedRead: newRun.pubmedRead,
        saturatedAngles: newRun.saturatedAngles,
      },
      variants: Object.fromEntries(
        Object.entries(variantRuns).map(([name, run]) => [
          name,
          {
            settings: VARIANTS[name],
            ...metrics(run, labels, allRelevant, strategy),
            scanned: run.scanned,
            latencyMs: run.ms,
            sources: run.sources,
            pubmedRead: run.pubmedRead,
            saturatedAngles: run.saturatedAngles,
            missedRelevant: [...allRelevant].filter((id) => !run.retrieved.some((x) => x.id === id)).length,
            referenceRelevantFound: reference.filter(
              (p) => (labels[p.id]?.grade ?? 0) >= 2 && run.retrieved.some((x) => x.id === p.id),
            ).length,
          },
        ]),
      ),
      expanded: {
        zenodoRetrieved: expanded.zenodo,
        regulatoryInWindow: expanded.regulatory,
        passing: expanded.passing.length,
        relevant: expanded.passing.filter((p) => (labels[p.id]?.grade ?? 0) >= 2).map((p) => p.title),
      },
    };
    console.log(JSON.stringify(result, null, 2));
    results.push(result);
  }
  // A variant comparison is its own experiment: keep it apart from the main results.
  const resultsFile = variantNames.length ? `${OUT}/variants-results.json` : `${OUT}/results.json`;
  // Merge with earlier runs by profile, so running a subset keeps the rest.
  const previous: { results?: { profile: string }[] } = existsSync(resultsFile)
    ? JSON.parse(readFileSync(resultsFile, "utf8"))
    : {};
  const ran = new Set(results.map((r) => r.profile as string));
  const merged = [...(previous.results ?? []).filter((r) => !ran.has(r.profile)), ...results];
  writeFileSync(
    resultsFile,
    JSON.stringify(
      {
        window: WINDOW,
        k: K,
        embeddings: embeddingsEnabled(),
        // Calculated from reported token usage at list rates, labelling only, this run.
        labellingCostUsd: Number(spend.usd.toFixed(4)),
        stopped: spend.stopped,
        results: merged,
      },
      null,
      2,
    ),
  );
  if (spend.stopped) throw new Error(`Benchmark stopped early: ${spend.stopped}. Results for unlabelled profiles are incomplete.`);
});

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { it } from "vitest";
import { mapWithConcurrency } from "@/lib/ai/evaluate";
import { decide, ESCALATION_MODEL, screenWith, TRIAGE_MODEL, type ScreenResult } from "@/lib/ai/triage";
import { BLOCKING_KINDS } from "@/lib/ai/usage";
import type { MonitoringTopic, Publication } from "@/lib/types";
import { loadBenchmarkEnv } from "@/test/benchmark/env";
import { BENCH_PROFILES } from "@/test/benchmark/profiles";

/**
 * The cheap relevance screen against the labelled benchmark set. For every
 * labelled record, both models are asked once; three strategies are scored
 * from those answers:
 *   haiku   — Haiku alone (uncertain counts as pass, as in production)
 *   sonnet  — Sonnet alone
 *   policy  — production: Haiku, with Sonnet deciding when Haiku is unsure
 *             or fails (lib/ai/triage.ts decide())
 * Metrics: recall of grade-3 and grade≥2 records (share passed on to the
 * full assessment), pass rate, and cost calculated from reported token usage.
 *
 *   SIGNAL_BENCHMARK=1 npx vitest run test/benchmark/__tests__/triage-benchmark.test.ts
 *
 * Needs benchmark/labels/<id>.json and benchmark/pool/<id>.json from the main
 * benchmark. Calls are recorded in ai_usage under workflow "benchmark".
 */

type Labels = Record<string, { grade: number; title: string }>;
type Pooled = Pick<Publication, "id" | "title" | "abstract" | "source" | "type" | "kind" | "origin" | "publishedAt">;

const BUDGET_USD = Number(process.env.SIGNAL_BENCHMARK_BUDGET_USD) || 20;
/** Ask Sonnet about every record (to score "Sonnet alone"), not only escalated ones. */
const SONNET_ALL = process.env.SIGNAL_TRIAGE_SONNET_ALL === "1";
/** Measured batch cost of one full assessment (docs/p0-report.md), midpoint. */
const ASSESSMENT_USD = 0.02;

interface Scored {
  grade: number;
  pass: boolean;
  costUsd: number;
}

function summarise(rows: Scored[]) {
  const recall = (min: number) => {
    const relevant = rows.filter((r) => r.grade >= min);
    return relevant.length ? Number((relevant.filter((r) => r.pass).length / relevant.length).toFixed(3)) : null;
  };
  return {
    records: rows.length,
    passRate: rows.length ? Number((rows.filter((r) => r.pass).length / rows.length).toFixed(3)) : 0,
    recallGrade3: recall(3),
    recallGrade2plus: recall(2),
    missedGrade3: rows.filter((r) => r.grade === 3 && !r.pass).length,
    costUsd: Number(rows.reduce((n, r) => n + r.costUsd, 0).toFixed(4)),
  };
}

/** A single-model answer as a pass/fail, the way production treats it. */
const passes = (a: ScreenResult) => !a.ok || a.decision !== "not_relevant";

it.skipIf(!process.env.SIGNAL_BENCHMARK)("benchmarks the cheap relevance screen", { timeout: 3_600_000 }, async () => {
  loadBenchmarkEnv();
  const only = process.env.SIGNAL_BENCHMARK_ONLY?.split(",");
  const results: Record<string, unknown>[] = [];
  let spent = 0;
  let stopped: string | null = null;

  for (const bp of BENCH_PROFILES.filter((p) => !only || only.includes(p.id))) {
    const labelFile = `benchmark/labels/${bp.id}.json`;
    const poolFile = `benchmark/pool/${bp.id}.json`;
    if (!existsSync(labelFile) || !existsSync(poolFile)) {
      console.log(`skip ${bp.id}: run the main benchmark first`);
      continue;
    }
    const labels: Labels = JSON.parse(readFileSync(labelFile, "utf8"));
    const pool: Pooled[] = (JSON.parse(readFileSync(poolFile, "utf8")) as Pooled[]).filter((p) => labels[p.id]);
    const topic: MonitoringTopic = {
      id: "t1",
      profile: bp.profile,
      sensitivity: "balanced",
      sources: ["pubmed"],
      active: true,
      backfilledAt: null,
      lastCheckedAt: null,
      createdAt: new Date().toISOString(),
    };
    const meta = { workflow: "benchmark" as const };

    // Answers are cached per record, so a rerun only screens new records.
    mkdirSync("benchmark/triage", { recursive: true });
    const cacheFile = `benchmark/triage/${bp.id}.json`;
    const cache: Record<string, { haiku: ScreenResult; sonnet: ScreenResult | null }> = existsSync(cacheFile)
      ? JSON.parse(readFileSync(cacheFile, "utf8"))
      : {};
    const answers = await mapWithConcurrency(pool, 8, async (p) => {
      const cached = cache[p.id];
      const needsSonnet = (h: ScreenResult) => SONNET_ALL || !h.ok || h.decision === "uncertain";
      if (cached && (cached.sonnet || !needsSonnet(cached.haiku))) return { p, ...cached };
      if (stopped) return null;
      const pub: Publication = { ...p, authors: [], summary: "", tags: [], organizations: [] };
      const haiku = cached?.haiku ?? (await screenWith(TRIAGE_MODEL, [topic], pub, undefined, meta));
      const sonnet = needsSonnet(haiku) ? await screenWith(ESCALATION_MODEL, [topic], pub, undefined, meta) : null;
      spent += (cached ? 0 : (haiku.costUsd ?? 0)) + (sonnet?.costUsd ?? 0);
      for (const a of [haiku, sonnet]) if (a && !a.ok && BLOCKING_KINDS.has(a.kind)) stopped = a.kind;
      if (spent > BUDGET_USD) stopped = `spending limit $${BUDGET_USD} reached`;
      if (stopped && ((!haiku.ok && BLOCKING_KINDS.has(haiku.kind)) || (sonnet && !sonnet.ok && BLOCKING_KINDS.has(sonnet.kind)))) return null;
      // Only real answers are cached; a failed call is retried on the next run.
      if (haiku.ok && (!sonnet || sonnet.ok)) cache[p.id] = { haiku, sonnet };
      return { p, haiku, sonnet };
    });
    writeFileSync(cacheFile, JSON.stringify(cache, null, 2));

    const done = answers.filter((a): a is NonNullable<typeof a> => a !== null);
    const withSonnet = done.filter((a): a is typeof a & { sonnet: ScreenResult } => a.sonnet !== null);
    const grade = (id: string) => labels[id].grade;
    const haikuRows = done.map((a) => ({ grade: grade(a.p.id), pass: passes(a.haiku), costUsd: a.haiku.costUsd ?? 0 }));
    // Sonnet alone is only scored when every record has a Sonnet answer.
    const sonnetRows =
      withSonnet.length === done.length
        ? withSonnet.map((a) => ({ grade: grade(a.p.id), pass: passes(a.sonnet), costUsd: a.sonnet.costUsd ?? 0 }))
        : null;
    const policyRows = done.map((a) => {
      const escalate = !a.haiku.ok || a.haiku.decision === "uncertain";
      const outcome = decide(a.haiku, escalate ? a.sonnet : null);
      return {
        grade: grade(a.p.id),
        pass: outcome.ok ? outcome.verdict.pass : true,
        costUsd: (a.haiku.costUsd ?? 0) + (escalate ? (a.sonnet?.costUsd ?? 0) : 0),
        escalated: escalate,
        escalationRuledOut: escalate && outcome.ok && !outcome.verdict.pass,
      };
    });
    // Escalation's incremental effect: what it ruled out that Haiku alone would have passed.
    const ruledOut = policyRows.filter((r) => r.escalationRuledOut);
    const escalationEffect = {
      escalated: policyRows.filter((r) => r.escalated).length,
      ruledOut: ruledOut.length,
      ruledOutRelevant: ruledOut.filter((r) => r.grade >= 2).length,
      ruledOutHighlyRelevant: ruledOut.filter((r) => r.grade === 3).length,
      costUsd: Number(done.reduce((n, a, i) => n + (policyRows[i].escalated ? (a.sonnet?.costUsd ?? 0) : 0), 0).toFixed(4)),
      avoidedAssessmentsUsd: Number((ruledOut.length * ASSESSMENT_USD).toFixed(4)),
    };
    const missed = done
      .filter((a, i) => grade(a.p.id) >= 2 && !policyRows[i].pass)
      .map((a) => ({ grade: grade(a.p.id), title: a.p.title, haiku: a.haiku.ok ? a.haiku.reason : a.haiku.kind }));

    const result = {
      profile: bp.id,
      models: { triage: TRIAGE_MODEL, escalation: ESCALATION_MODEL },
      haiku: summarise(haikuRows),
      sonnet: sonnetRows ? summarise(sonnetRows) : null,
      policy: { ...summarise(policyRows), escalationRate: done.length ? Number((policyRows.filter((r) => r.escalated).length / done.length).toFixed(3)) : 0 },
      escalationEffect,
      missedByPolicy: missed,
      complete: done.length === pool.length,
    };
    console.log(JSON.stringify(result, null, 2));
    results.push(result);
    if (stopped) break;
  }
  writeFileSync(
    "benchmark/triage-results.json",
    JSON.stringify({ costUsd: Number(spent.toFixed(4)), stopped, note: "Costs calculated from reported token usage at list rates.", results }, null, 2),
  );
  if (stopped) throw new Error(`Screening benchmark stopped early: ${stopped}`);
});

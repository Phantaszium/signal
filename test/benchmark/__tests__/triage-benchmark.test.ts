import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { it } from "vitest";
import { mapWithConcurrency } from "@/lib/ai/evaluate";
import { decide, ESCALATION_MODEL, screenWith, TRIAGE_MODEL, type ScreenResult } from "@/lib/ai/triage";
import { BLOCKING_KINDS } from "@/lib/ai/usage";
import type { MonitoringTopic, Publication } from "@/lib/types";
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

    const answers = await mapWithConcurrency(pool, 8, async (p) => {
      if (stopped) return null;
      const pub: Publication = { ...p, authors: [], summary: "", tags: [], organizations: [] };
      const [haiku, sonnet] = await Promise.all([
        screenWith(TRIAGE_MODEL, [topic], pub, undefined, meta),
        screenWith(ESCALATION_MODEL, [topic], pub, undefined, meta),
      ]);
      spent += (haiku.costUsd ?? 0) + (sonnet.costUsd ?? 0);
      for (const a of [haiku, sonnet]) if (!a.ok && BLOCKING_KINDS.has(a.kind)) stopped = a.kind;
      if (spent > BUDGET_USD) stopped = `spending limit $${BUDGET_USD} reached`;
      return { p, haiku, sonnet };
    });

    const done = answers.filter((a): a is NonNullable<typeof a> => a !== null);
    const grade = (id: string) => labels[id].grade;
    const haikuRows = done.map((a) => ({ grade: grade(a.p.id), pass: passes(a.haiku), costUsd: a.haiku.costUsd ?? 0 }));
    const sonnetRows = done.map((a) => ({ grade: grade(a.p.id), pass: passes(a.sonnet), costUsd: a.sonnet.costUsd ?? 0 }));
    const policyRows = done.map((a) => {
      const escalate = !a.haiku.ok || a.haiku.decision === "uncertain";
      const outcome = decide(a.haiku, escalate ? a.sonnet : null);
      return {
        grade: grade(a.p.id),
        pass: outcome.ok ? outcome.verdict.pass : true,
        costUsd: (a.haiku.costUsd ?? 0) + (escalate ? (a.sonnet.costUsd ?? 0) : 0),
        escalated: escalate,
      };
    });
    const missed = done
      .filter((a, i) => grade(a.p.id) >= 2 && !policyRows[i].pass)
      .map((a) => ({ grade: grade(a.p.id), title: a.p.title, haiku: a.haiku.ok ? a.haiku.reason : a.haiku.kind }));

    const result = {
      profile: bp.id,
      models: { triage: TRIAGE_MODEL, escalation: ESCALATION_MODEL },
      haiku: summarise(haikuRows),
      sonnet: summarise(sonnetRows),
      policy: { ...summarise(policyRows), escalationRate: done.length ? Number((policyRows.filter((r) => r.escalated).length / done.length).toFixed(3)) : 0 },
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

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { anthropic, evaluationParams, parseEvaluation } from "@/lib/ai/evaluate";
import { costUsd, usageOf } from "@/lib/monitoring/cost";
import { publicationsByIds } from "@/lib/db/evaluations";
import { db } from "@/lib/supabase/admin";
import { parseStudentProfile } from "@/lib/profile/student";
import { loadBenchmarkEnv } from "@/test/benchmark/env";
import { BENCH_PROFILES } from "@/test/benchmark/profiles";
import type { MonitoringTopic, Publication, StudentProfile } from "@/lib/types";

/**
 * Compares assessment models on the production request (same prompt, schema,
 * effort and server-side fallback as lib/ai/evaluate.ts), one direct call per
 * item and model:
 *
 *   * the 62 human-review items (benchmark/review), and
 *   * the papers assessed for the preview-test topics, where Opus 5.5 declined
 *     most microbiology and CRISPR/phage records (read from the database,
 *     read-only; nothing is written back).
 *
 * Records per attempt: model, refusal category, fallback, tokens, cost
 * (calculated from token usage), latency and whether the output parsed.
 * Results go to benchmark/model-compare/ (git-ignored until the human labels
 * are finished, so the reviewer never sees AI grades).
 *
 *   SIGNAL_MODEL_COMPARE=1 SIGNAL_COMPARE_MODELS=claude-opus-5-5,claude-sonnet-5-5 \
 *     npx vitest run test/benchmark/__tests__/model-compare.test.ts
 */

const OUT = "benchmark/model-compare";
const BUDGET = Number(process.env.SIGNAL_COMPARE_BUDGET ?? 8);
const MODELS = (process.env.SIGNAL_COMPARE_MODELS ?? "claude-opus-5-5,claude-sonnet-5-5").split(",");

interface Case {
  id: string;
  set: "review" | "preview";
  group: string;
  topic: MonitoringTopic;
  pub: Publication;
  student?: StudentProfile;
}

interface Attempt {
  model: string;
  kind: "message" | "fallback_message";
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  usd: number;
}

export interface CompareResult {
  caseId: string;
  set: Case["set"];
  group: string;
  requested: string;
  servedBy: string | null;
  stopReason: string | null;
  refusalCategory: string | null;
  fellBack: boolean;
  attempts: Attempt[];
  usd: number;
  latencyMs: number;
  ok: boolean;
  failure?: string;
  score?: number;
  kind?: string;
  significance?: string;
  reason?: string;
}

const benchTopic = (id: string, profile: MonitoringTopic["profile"]): MonitoringTopic => ({
  id,
  profile,
  sensitivity: "balanced",
  sources: ["pubmed"],
  active: true,
  backfilledAt: null,
  lastCheckedAt: null,
  createdAt: "2026-12-01T00:00:00Z",
});

function reviewCases(): Case[] {
  const key: Record<string, { profile: string; publicationId: string }> = JSON.parse(readFileSync("benchmark/review/key.json", "utf8"));
  const pools = new Map<string, Publication[]>();
  const cases: Case[] = [];
  for (const [id, k] of Object.entries(key)) {
    const bp = BENCH_PROFILES.find((p) => p.id === k.profile)!;
    if (!pools.has(bp.id)) pools.set(bp.id, JSON.parse(readFileSync(`benchmark/pool/${bp.id}.json`, "utf8")));
    const raw = pools.get(bp.id)!.find((p) => p.id === k.publicationId)!;
    const pub: Publication = { ...raw, authors: raw.authors ?? [], summary: raw.summary ?? "", tags: raw.tags ?? [], organizations: raw.organizations ?? [] };
    cases.push({ id, set: "review", group: bp.id, topic: benchTopic(bp.id, bp.profile), pub });
  }
  return cases;
}

/** Topics from the preview end-to-end test (test accounts only). */
const PREVIEW_TOPICS: Record<string, string> = {
  "d96bb3f7-07cc-4c1d-b2d7-b824d0617eba": "preview-spectinomycin",
  "32131364-a031-4d38-980f-01c0dc2eaa3a": "preview-crispr-phage",
};

async function previewCases(): Promise<Case[]> {
  const ids = Object.keys(PREVIEW_TOPICS);
  const { data: topics, error } = await db().from("topics").select("id, user_id, definition").in("id", ids);
  if (error) throw error;
  const cases: Case[] = [];
  for (const t of topics ?? []) {
    const { data: prof } = await db().from("profiles").select("research_profile").eq("id", t.user_id).maybeSingle();
    const student = prof ? parseStudentProfile(prof.research_profile) : undefined;
    // Papers assessed for this topic, plus the batch the CRISPR account's run
    // submitted (recorded without a topic id).
    const { data: usage } = await db().from("ai_usage").select("publication_id, topic_id, user_id").eq("stage", "assessment").or(`topic_id.eq.${t.id},and(topic_id.is.null,user_id.eq.${t.user_id})`);
    const pubIds = [...new Set((usage ?? []).map((u) => u.publication_id).filter(Boolean))] as string[];
    const def = t.definition as Partial<MonitoringTopic["profile"]>;
    const topic = benchTopic(t.id, {
      program: "", description: "", synonyms: [], genes: [], organisms: [], diseases: [], techniques: [], organizations: [], exclusions: [], keywords: [],
      ...def,
    });
    for (const pub of await publicationsByIds(pubIds)) {
      cases.push({ id: `${PREVIEW_TOPICS[t.id]}__${pub.id}`, set: "preview", group: PREVIEW_TOPICS[t.id], topic, pub, student });
    }
  }
  return cases;
}

async function runOne(c: Case, model: string): Promise<CompareResult> {
  const params = { ...evaluationParams([c.topic], c.pub, c.student), model };
  const started = Date.now();
  const base = { caseId: c.id, set: c.set, group: c.group, requested: model };
  try {
    const message = await anthropic().beta.messages.create({
      ...params,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    const latencyMs = Date.now() - started;
    const iterations = (message.usage as { iterations?: Record<string, unknown>[] | null }).iterations ?? [];
    const attempts: Attempt[] = (iterations.length ? iterations : [{ ...message.usage, type: "message" }]).map((it) => {
      const kind = it.type === "fallback_message" ? "fallback_message" : "message";
      const m = kind === "fallback_message" ? String(it.model) : (it.model as string | undefined) ?? model;
      const u = usageOf(it as Parameters<typeof usageOf>[0])!;
      return { model: m, kind, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, usd: costUsd(u, m) };
    });
    const fellBack = attempts.some((a) => a.kind === "fallback_message");
    const outcome = parseEvaluation(message, [c.topic.id]);
    const stop = message as { stop_reason: string | null; stop_details?: { category?: string | null } | null };
    // A refusal before fallback is recorded on the declined hop's content block.
    const fb = message.content.find((b) => b.type === "fallback") as { trigger?: { category?: string | null } } | undefined;
    return {
      ...base,
      servedBy: message.model,
      stopReason: stop.stop_reason,
      refusalCategory: stop.stop_details?.category ?? fb?.trigger?.category ?? (fellBack ? "unknown" : null),
      fellBack,
      attempts,
      usd: attempts.reduce((s, a) => s + a.usd, 0),
      latencyMs,
      ok: outcome.ok,
      ...(outcome.ok
        ? { score: outcome.assessment.relevance.score, kind: outcome.assessment.relevanceKind, significance: outcome.assessment.significance?.level, reason: outcome.assessment.relevance.reason }
        : { failure: `${outcome.kind}: ${outcome.reason}` }),
    };
  } catch (error) {
    return { ...base, servedBy: null, stopReason: null, refusalCategory: null, fellBack: false, attempts: [], usd: 0, latencyMs: Date.now() - started, ok: false, failure: `error: ${error instanceof Error ? error.message.slice(0, 200) : error}` };
  }
}

async function mapLimit<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await f(xs[i]);
    }
  }));
  return out;
}

it.skipIf(!process.env.SIGNAL_MODEL_COMPARE)("compares assessment models", { timeout: 3_600_000 }, async () => {
  loadBenchmarkEnv();
  mkdirSync(OUT, { recursive: true });
  const file = `${OUT}/results.json`;
  const results: CompareResult[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  const done = new Set(results.map((r) => `${r.requested}|${r.caseId}`));
  let spent = results.reduce((s, r) => s + r.usd, 0);

  // Preview cases per topic, capped (deterministic: sorted by id) to keep
  // the run inside the approved budget.
  const previewMax = Number(process.env.SIGNAL_COMPARE_PREVIEW_MAX ?? Infinity);
  const preview = (await previewCases()).sort((a, b) => a.id.localeCompare(b.id));
  const groups = [...new Set(preview.map((c) => c.group))];
  const capped = groups.flatMap((g) => preview.filter((c) => c.group === g).slice(0, Math.ceil(previewMax / groups.length)));
  const cases = [...reviewCases(), ...capped];
  console.log(`cases: ${cases.length} (${cases.filter((c) => c.set === "preview").length} preview); already spent $${spent.toFixed(2)}`);
  const jobs = cases.flatMap((c) => MODELS.map((m) => ({ c, m }))).filter((j) => !done.has(`${j.m}|${j.c.id}`));

  await mapLimit(jobs, 4, async ({ c, m }) => {
    if (spent >= BUDGET) return;
    const r = await runOne(c, m);
    spent += r.usd;
    results.push(r);
    writeFileSync(file, JSON.stringify(results, null, 1));
    console.log(`${m.padEnd(18)} ${c.id.slice(0, 50).padEnd(50)} ${r.ok ? "ok " : "ERR"} ${r.fellBack ? `fallback(${r.refusalCategory})->${r.servedBy}` : ""} $${r.usd.toFixed(4)} ${r.latencyMs}ms total $${spent.toFixed(2)}`);
  });
  if (spent >= BUDGET) console.log(`stopped at budget $${BUDGET}`);
});
